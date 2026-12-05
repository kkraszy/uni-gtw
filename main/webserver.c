#include "webserver.h"
#include "background_worker.h"
#include "channel.h"
#include "prometheus.h"
#include "radio.h"
#include "config.h"
#include "mqtt.h"
#include "prometheus.h"
#include "status_led.h"
#include "hardware_presets.h"
#include "utils.h"
#include "wifi_manager.h"

#include <string.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#include "cosmo/cosmo.h"
#include "esp_app_desc.h"
#include "esp_system.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mdns.h"
#include "radio.h"

static const char *TAG = "webserver";

extern int           g_mqtt_status; /* enum mqtt_status_t */

/* ── Config ──────────────────────────────────────────────────────────────── */

#define MAX_WS_CLIENTS    8
#define CONSOLE_BUF_SIZE  512
#define HISTORY_BUF_SIZE  4096

/* ── State ───────────────────────────────────────────────────────────────── */

static httpd_handle_t    s_server   = NULL;
static int               s_ws_fds[MAX_WS_CLIENTS];
static SemaphoreHandle_t s_ws_mutex;

static char  s_history[HISTORY_BUF_SIZE];
static int   s_history_write = 0;
static bool  s_history_full  = false;

/* ── Auth ────────────────────────────────────────────────────────────────── */

static bool check_auth(httpd_req_t *req)
{
    config_lock();
    bool enabled = g_config.web_password_enabled;
    config_unlock();
    if (!enabled) return true;

    char pw[128] = {0};
    if (httpd_req_get_hdr_value_str(req, "X-Auth", pw, sizeof(pw)) != ESP_OK)
        return false;

    config_lock();
    bool ok = utils_crypto_verify_password(pw, sstr_cstr(g_config.web_password));
    config_unlock();
    return ok;
}

bool webserver_check_auth(httpd_req_t *req) { return check_auth(req); }

/* ── Embedded file handlers ──────────────────────────────────────────────── */

#define STATIC_FILE_HANDLER(sym, ctype)                                          \
    extern const uint8_t sym##_start[] asm("_binary_" #sym "_start");           \
    extern const uint8_t sym##_end[]   asm("_binary_" #sym "_end");             \
    static esp_err_t sym##_handler(httpd_req_t *req)                            \
    {                                                                            \
        httpd_resp_set_type(req, ctype);                                         \
        httpd_resp_send(req, (const char *)sym##_start,                          \
                        sym##_end - sym##_start);                                \
        return ESP_OK;                                                           \
    }

STATIC_FILE_HANDLER(index_html, "text/html")
STATIC_FILE_HANDLER(app_js,    "application/javascript")
STATIC_FILE_HANDLER(app_css,   "text/css")

/* ── History buffer ──────────────────────────────────────────────────────── */

static void history_append_locked(const char *str, size_t len)
{
    for (size_t i = 0; i < len; i++) {
        s_history[s_history_write] = str[i];
        s_history_write = (s_history_write + 1) % HISTORY_BUF_SIZE;
        if (s_history_write == 0)
            s_history_full = true;
    }
}

static char *history_snapshot(size_t *out_len)
{
    xSemaphoreTake(s_ws_mutex, portMAX_DELAY);

    int len  = s_history_full ? HISTORY_BUF_SIZE : s_history_write;
    int tail = s_history_write;

    if (len == 0) {
        xSemaphoreGive(s_ws_mutex);
        *out_len = 0;
        return NULL;
    }

    char *buf = malloc((size_t)len + 1);
    if (buf) {
        if (!s_history_full) {
            memcpy(buf, s_history, (size_t)len);
        } else {
            int first = HISTORY_BUF_SIZE - tail;
            memcpy(buf, s_history + tail, (size_t)first);
            memcpy(buf + first, s_history, (size_t)tail);
        }
        buf[len] = '\0';
    }

    xSemaphoreGive(s_ws_mutex);
    *out_len = (size_t)len;
    return buf;
}

/* ── WebSocket async-send helpers ────────────────────────────────────────── */

typedef struct {
    httpd_handle_t hd;
    int            fd;
    char           json[];
} ws_send_work_t;

static void ws_send_work(void *arg)
{
    ws_send_work_t *w = arg;
    httpd_ws_frame_t pkt = {
        .final      = true,
        .fragmented = false,
        .type       = HTTPD_WS_TYPE_TEXT,
        .payload    = (uint8_t *)w->json,
        .len        = strlen(w->json),
    };
    esp_err_t err = httpd_ws_send_frame_async(w->hd, w->fd, &pkt);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "WS send fd=%d failed (%d), closing session", w->fd, err);
        xSemaphoreTake(s_ws_mutex, portMAX_DELAY);
        for (int i = 0; i < MAX_WS_CLIENTS; i++)
            if (s_ws_fds[i] == w->fd) s_ws_fds[i] = -1;
        xSemaphoreGive(s_ws_mutex);
        httpd_sess_trigger_close(w->hd, w->fd);
    }
    free(w);
}

static void ws_queue_send(int fd, const char *json)
{
    if (!s_server) return;
    size_t jlen = strlen(json);
    ws_send_work_t *w = malloc(sizeof(*w) + jlen + 1);
    if (!w) return;
    w->hd = s_server;
    w->fd = fd;
    memcpy(w->json, json, jlen + 1);
    if (httpd_queue_work(s_server, ws_send_work, w) != ESP_OK)
        free(w);
}

/* ── WebSocket helpers ───────────────────────────────────────────────────── */

static void ws_remove_fd_locked(int fd)
{
    for (int i = 0; i < MAX_WS_CLIENTS; i++)
        if (s_ws_fds[i] == fd) s_ws_fds[i] = -1;
}

static void ws_send_history(int fd)
{
    size_t hist_len;
    char  *hist = history_snapshot(&hist_len);
    if (!hist) return;

    struct ws_server_message_t msg;
    ws_server_message_t_init(&msg);
    msg.tag = ws_server_message_t_console;
    msg.value.console.payload = sstr(hist);
    free(hist);

    sstr_t out = sstr_new();
    json_marshal_ws_server_message_t(&msg, out);
    ws_server_message_t_clear(&msg);
    ws_queue_send(fd, sstr_cstr(out));
    sstr_free(out);
}

/* ── WS broadcast / send helpers (public) ───────────────────────────────── */

void webserver_ws_broadcast_json(const char *json)
{
    if (!s_server) return;
    xSemaphoreTake(s_ws_mutex, portMAX_DELAY);
    int fds[MAX_WS_CLIENTS];
    int nfds = 0;
    for (int i = 0; i < MAX_WS_CLIENTS; i++)
        if (s_ws_fds[i] != -1) fds[nfds++] = s_ws_fds[i];
    xSemaphoreGive(s_ws_mutex);

    for (int i = 0; i < nfds; i++)
        ws_queue_send(fds[i], json);
}

void webserver_ws_send_json_to_fd(int fd, const char *json)
{
    ws_queue_send(fd, json);
}

/* ── Status broadcast ────────────────────────────────────────────────────── */

static void build_and_send_status(int fd /* -1 = broadcast */)
{
    wifi_mgr_mode_t mode = wifi_manager_get_mode();
    int8_t rssi;
    bool   has_rssi = wifi_manager_get_rssi(&rssi);
    time_t now      = time(NULL);
    int64_t uptime_us = esp_timer_get_time();
    int64_t uptime_s  = uptime_us / 1000000LL;

    char sta_ssid[33] = {0};
    bool has_ssid = wifi_manager_get_sta_ssid(sta_ssid, sizeof(sta_ssid));

    /* Map radio_state_t to radio_status_t */
    int radio_status;
    switch (radio_get_state()) {
    case RADIO_STATE_OK:             radio_status = radio_status_t_ok; break;
    case RADIO_STATE_ERROR:          radio_status = radio_status_t_error; break;
    default:                         radio_status = radio_status_t_not_configured; break;
    }

    struct ws_server_message_t msg;
    ws_server_message_t_init(&msg);
    msg.tag = ws_server_message_t_status;

    struct ws_status_payload_t *p = &msg.value.status.payload;
    p->uptime       = uptime_s;
    p->time         = (int64_t)now;
    p->wifi_mode    = (mode == WIFI_MGR_MODE_AP) ? wifi_mode_t_ap : wifi_mode_t_sta;
    p->radio_status = radio_status;
    p->mqtt_status  = g_mqtt_status;

    if (has_rssi) {
        p->has_wifi_rssi = 1;
        p->wifi_rssi     = rssi;
    }
    if (has_ssid) {
        p->has_wifi_ssid = 1;
        p->wifi_ssid     = sstr(sta_ssid);
    }

    sstr_t out = sstr_new();
    json_marshal_ws_server_message_t(&msg, out);
    ws_server_message_t_clear(&msg);

    if (fd == -1)
        webserver_ws_broadcast_json(sstr_cstr(out));
    else
        webserver_ws_send_json_to_fd(fd, sstr_cstr(out));
    sstr_free(out);
}

static void status_timer_cb(void *arg)
{
    (void)arg;
    build_and_send_status(-1);
}

void webserver_start_status_timer(void)
{
    esp_timer_handle_t t;
    esp_timer_create_args_t args = {
        .callback = status_timer_cb,
        .name     = "ws_status",
    };
    ESP_ERROR_CHECK(esp_timer_create(&args, &t));
    ESP_ERROR_CHECK(esp_timer_start_periodic(t, 10ULL * 1000 * 1000));
}

/* ── WiFi scan task ──────────────────────────────────────────────────────── */

typedef struct {
    int fd;
} scan_task_arg_t;

static void scan_task(void *arg)
{
    scan_task_arg_t *a = (scan_task_arg_t *)arg;
    int fd = a->fd;
    free(a);

    wifi_scan_result_t results[WIFI_SCAN_MAX_APS];
    uint16_t count = WIFI_SCAN_MAX_APS;
    esp_err_t err  = wifi_manager_scan(results, &count);

    struct ws_server_message_t msg;
    ws_server_message_t_init(&msg);
    msg.tag = ws_server_message_t_wifi_scan_result;

    if (err == ESP_OK && count > 0) {
        msg.value.wifi_scan_result.payload =
            malloc((size_t)count * sizeof(struct wifi_ap_info_t));
        if (msg.value.wifi_scan_result.payload) {
            for (uint16_t i = 0; i < count; i++) {
                wifi_ap_info_t_init(&msg.value.wifi_scan_result.payload[i]);
                msg.value.wifi_scan_result.payload[i].ssid = sstr(results[i].ssid);
                msg.value.wifi_scan_result.payload[i].rssi = results[i].rssi;
                msg.value.wifi_scan_result.payload[i].auth = results[i].authmode;
            }
            msg.value.wifi_scan_result.payload_len = (int)count;
        }
    }

    sstr_t out = sstr_new();
    json_marshal_ws_server_message_t(&msg, out);
    ws_server_message_t_clear(&msg);

    webserver_ws_send_json_to_fd(fd, sstr_cstr(out));
    sstr_free(out);
    vTaskDelete(NULL);
}


/* ── Incoming WS message dispatch ───────────────────────────────────────── */

static void ws_dispatch(int fd, const char *text)
{
    struct ws_client_message_t msg;
    ws_client_message_t_init(&msg);

    sstr_t in = sstr_of(text, strlen(text));
    int rc = json_unmarshal_ws_client_message_t(in, &msg);
    sstr_free(in);

    if (rc != 0) {
        ESP_LOGW(TAG, "WS parse error: rc=%d", rc);
        ws_client_message_t_clear(&msg);
        return;
    }

    switch (msg.tag) {
    case ws_client_message_t_create_channel: {
        const struct ws_create_channel_msg_t *m = &msg.value.create_channel;
        channel_create(
            sstr_cstr(m->name),
            sstr_length(m->proto) > 0 ? sstr_cstr(m->proto) : "1way",
            m->device_class, m->has_device_class,
            m->has_mqtt_name ? sstr_cstr(m->mqtt_name) : NULL,
            m->has_mqtt_name
        );
        radio_update_channel_hopping_mode();
        break;
    }

    case ws_client_message_t_delete_channel:
        channel_delete(msg.value.delete_channel.serial);
        radio_update_channel_hopping_mode();
        break;

    case ws_client_message_t_channel_cmd: {
        const struct ws_channel_cmd_msg_t *m = &msg.value.channel_cmd;
        cosmo_cmd_t cosmo_cmd;
        if (!utils_cmd_name_to_cosmo(m->cmd_name, &cosmo_cmd)) break;
        uint8_t extra = m->has_extra_payload ? (uint8_t)m->extra_payload : 0;
        channel_send_cmd(m->serial, cosmo_cmd, extra);
        prometheus_inc_tx_web();
        background_worker_inhibit_position_query();
        break;
    }

    case ws_client_message_t_update_channel:
        channel_update(msg.value.update_channel.serial, &msg.value.update_channel);
        radio_update_channel_hopping_mode();
        break;

    case ws_client_message_t_wifi_scan: {
        scan_task_arg_t *a = malloc(sizeof(*a));
        if (a) {
            a->fd = fd;
            if (xTaskCreate(scan_task, "wifi_scan", 4096, a, 5, NULL) != pdPASS)
                free(a);
        }
        break;
    }

    case ws_client_message_t_wifi_set_credentials: {
        const struct ws_wifi_set_credentials_msg_t *m = &msg.value.wifi_set_credentials;
        wifi_manager_set_credentials(
            sstr_cstr(m->ssid),
            sstr_cstr(m->password)
        );
        break;
    }

    default:
        ESP_LOGW(TAG, "Unhandled WS message tag %d", (int)msg.tag);
        break;
    }

    ws_client_message_t_clear(&msg);
}

/* ── WebSocket handlers ───────────────────────────────────────────────────── */


static esp_err_t ws_pre_handshake_cb(httpd_req_t *req)
{
    config_lock();
    bool pw_enabled = g_config.web_password_enabled;
    config_unlock();
    if (pw_enabled) {
        char query[256] = {0};
        char auth_buf[128] = {0};
        httpd_req_get_url_query_str(req, query, sizeof(query));
        httpd_query_key_value(query, "auth", auth_buf, sizeof(auth_buf));
        config_lock();
        bool ok = utils_crypto_verify_password(auth_buf,
                                               sstr_cstr(g_config.web_password));
        config_unlock();
        if (!ok) {
            httpd_resp_set_hdr(req, "WWW-Authenticate", "X-Auth");
            httpd_resp_send_err(req, HTTPD_401_UNAUTHORIZED, "Unauthorized");
            return ESP_FAIL;
        }
    }

    return ESP_OK;
}

static esp_err_t ws_post_handshake_cb(httpd_req_t *req)
{
    int fd = httpd_req_to_sockfd(req);

    xSemaphoreTake(s_ws_mutex, portMAX_DELAY);
    bool has_slot = false;
    for (int i = 0; i < MAX_WS_CLIENTS; i++) {
        if (s_ws_fds[i] == -1) { has_slot = true; break; }
    }
    xSemaphoreGive(s_ws_mutex);

    if (!has_slot) {
        ESP_LOGW(TAG, "WS client list full, dropping fd=%d", fd);
        return ESP_OK;
    }

    ws_send_history(fd);
    channel_send_all(fd);
    build_and_send_status(fd);

    xSemaphoreTake(s_ws_mutex, portMAX_DELAY);
    for (int i = 0; i < MAX_WS_CLIENTS; i++) {
        if (s_ws_fds[i] == -1) { s_ws_fds[i] = fd; break; }
    }
    xSemaphoreGive(s_ws_mutex);

    ESP_LOGI(TAG, "WS client connected fd=%d", fd);
    return ESP_OK;
}

static esp_err_t ws_handler(httpd_req_t *req)
{

    httpd_ws_frame_t frame = { .type = HTTPD_WS_TYPE_TEXT };
    esp_err_t ret = httpd_ws_recv_frame(req, &frame, 0);
    if (ret != ESP_OK) return ret;

    uint8_t *buf = NULL;
    if (frame.len > 0) {
        buf = calloc(1, frame.len + 1);
        if (!buf) return ESP_ERR_NO_MEM;
        frame.payload = buf;
        ret = httpd_ws_recv_frame(req, &frame, frame.len);
        if (ret != ESP_OK) {
            free(buf);
            return ret;
        }
    }

    if (frame.type == HTTPD_WS_TYPE_TEXT && buf) {
        ws_dispatch(httpd_req_to_sockfd(req), (char *)buf);
    } else if (frame.type == HTTPD_WS_TYPE_CLOSE) {
        int fd = httpd_req_to_sockfd(req);
        xSemaphoreTake(s_ws_mutex, portMAX_DELAY);
        ws_remove_fd_locked(fd);
        xSemaphoreGive(s_ws_mutex);
        ESP_LOGI(TAG, "WS client disconnected fd=%d", fd);
    }

    free(buf);
    return ret;
}

/* ── gtw_console_log ─────────────────────────────────────────────────────── */

void gtw_console_log(const char *fmt, ...)
{
    char msg[CONSOLE_BUF_SIZE];
    va_list args;
    va_start(args, fmt);
    vsnprintf(msg, sizeof(msg), fmt, args);
    va_end(args);

    ESP_LOGI("gtw", "%s", msg);

    xSemaphoreTake(s_ws_mutex, portMAX_DELAY);
    history_append_locked(msg, strlen(msg));
    history_append_locked("\n", 1);
    int fds[MAX_WS_CLIENTS];
    int nfds = 0;
    for (int i = 0; i < MAX_WS_CLIENTS; i++)
        if (s_ws_fds[i] != -1) fds[nfds++] = s_ws_fds[i];
    xSemaphoreGive(s_ws_mutex);

    if (nfds == 0 || !s_server) return;

    struct ws_server_message_t ws_msg;
    ws_server_message_t_init(&ws_msg);
    ws_msg.tag = ws_server_message_t_console;
    ws_msg.value.console.payload = sstr(msg);

    sstr_t out = sstr_new();
    json_marshal_ws_server_message_t(&ws_msg, out);
    ws_server_message_t_clear(&ws_msg);

    for (int i = 0; i < nfds; i++)
        ws_queue_send(fds[i], sstr_cstr(out));
    sstr_free(out);
}

/* ── Packet broadcast ────────────────────────────────────────────────────── */

void webserver_ws_broadcast_packet(bool is_tx,
                                   const uint8_t *raw_bytes, int raw_len,
                                   bool valid, const cosmo_packet_t *pkt)
{
    /* base64-encode the raw bytes (9 bytes → 12 base64 chars + NUL) */
    char b64[((COSMO_RAW_PACKET_LEN + 2) / 3) * 4 + 1];
    utils_base64_encode(raw_bytes, (size_t)raw_len, b64);

    struct ws_server_message_t msg;
    ws_server_message_t_init(&msg);
    msg.tag = is_tx ? ws_server_message_t_packet_tx : ws_server_message_t_packet_rx;

    struct ws_packet_info_t *info =
        is_tx ? &msg.value.packet_tx.payload : &msg.value.packet_rx.payload;

    info->raw   = sstr(b64);
    info->valid = valid;

    if (valid && pkt) {
        info->has_serial        = 1;
        info->serial            = pkt->serial;
        info->has_cmd           = 1;
        info->cmd               = (int)pkt->cmd;
        info->has_proto         = 1;
        info->proto             = sstr(pkt->proto == PROTO_COSMO_2WAY ? "2way" : "1way");
        info->has_counter       = 1;
        info->counter           = pkt->counter;
        info->has_extra_payload = 1;
        info->extra_payload     = (int)pkt->extra_payload;
    }

    sstr_t out = sstr_new();
    json_marshal_ws_server_message_t(&msg, out);
    ws_server_message_t_clear(&msg);

    webserver_ws_broadcast_json(sstr_cstr(out));
    sstr_free(out);
}

/* ── Settings REST handlers ──────────────────────────────────────────────── */

/* Serialise the current config (excluding channels and password hash) and send it.
 * For GET /api/settings. Channels and web_password are not included. */
static esp_err_t send_settings_json(httpd_req_t *req)
{
    /* Temporarily clear web_password and channels so they are not serialised.
     * The full config with channels and password hash is only in backup. */
    config_lock();
    sstr_t saved_pw              = g_config.web_password;
    g_config.web_password        = sstr("");
    struct cosmo_channel_t *saved_channels = g_config.channels;
    int saved_channels_len       = g_config.channels_len;
    g_config.channels            = NULL;
    g_config.channels_len        = 0;
    sstr_t json                  = sstr_new();
    json_marshal_gateway_config_t(&g_config, json);
    sstr_free(g_config.web_password);
    g_config.web_password        = saved_pw;
    g_config.channels            = saved_channels;
    g_config.channels_len        = saved_channels_len;
    config_unlock();

    httpd_resp_set_type(req, "application/json");
    httpd_resp_send(req, sstr_cstr(json), (ssize_t)sstr_length(json));
    sstr_free(json);
    return ESP_OK;
}

static esp_err_t settings_get_handler(httpd_req_t *req)
{
    REQUIRE_AUTH(req);
    return send_settings_json(req);
}

static const char *hardware_preset_id_to_str(enum hardware_preset_t preset)
{
    switch (preset) {
    case hardware_preset_t_alufers_esp_cc1101_board:
        return "alufers_esp_cc1101_board";
    case hardware_preset_t_heltec_v4:
        return "heltec_v4";
    case hardware_preset_t_xiao_esp32s3_wio_sx1262:
        return "xiao_esp32s3_wio_sx1262";
    case hardware_preset_t_custom:
    default:
        return "custom";
    }
}

static esp_err_t hardware_presets_get_handler(httpd_req_t *req)
{
    size_t count = 0;
    const hardware_preset_def_t *defs = hardware_presets_get_all(&count);

    struct hardware_presets_list_t list;
    hardware_presets_list_t_init(&list);

    if (count > 0) {
        list.presets = calloc(count, sizeof(*list.presets));
        if (!list.presets) {
            httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "OOM");
            return ESP_OK;
        }
        list.presets_len = (int)count;

        for (size_t i = 0; i < count; i++) {
            hardware_preset_info_t_init(&list.presets[i]);
            list.presets[i].id = sstr(hardware_preset_id_to_str(defs[i].id));
            list.presets[i].name = sstr(defs[i].name);
            list.presets[i].description = sstr(defs[i].description);
            list.presets[i].hardware = defs[i].hardware;
        }
    }

    sstr_t json = sstr_new();
    json_marshal_hardware_presets_list_t(&list, json);
    hardware_presets_list_t_clear(&list);

    httpd_resp_set_type(req, "application/json");
    httpd_resp_send(req, sstr_cstr(json), (ssize_t)sstr_length(json));
    sstr_free(json);
    return ESP_OK;
}

static void apply_settings_from_buf(const char *buf, int len)
{
    /* Use json_unmarshal_selected to update only the non-channel config fields.
     * The channels field is NOT included in the mask, so it is left untouched. */
    uint64_t mask[gateway_config_t_FIELD_MASK_WORD_COUNT] = {0};
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_hostname);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_mqtt);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_hardware);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_hardware_preset);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_position_status_query_interval_s);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_web_password_enabled);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_web_password);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_language);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_control_view);
    JSON_GEN_C_FIELD_MASK_SET(mask, gateway_config_t_FIELD_prometheus_enable);

    /* Save previous password before unmarshal overwrites it */
    config_lock();
    sstr_t prev_pw = sstr_dup(g_config.web_password);
    config_unlock();

    sstr_t in = sstr_of(buf, (size_t)len);

    config_lock();
    /* Free old sstr_t values before unmarshal overwrites them (prevents leak). */
    sstr_free(g_config.hostname);         g_config.hostname = NULL;
    sstr_free(g_config.mqtt.url);         g_config.mqtt.url = NULL;
    sstr_free(g_config.mqtt.username);    g_config.mqtt.username = NULL;
    sstr_free(g_config.mqtt.password);    g_config.mqtt.password = NULL;
    sstr_free(g_config.mqtt.ha_prefix);   g_config.mqtt.ha_prefix = NULL;
    sstr_free(g_config.mqtt.mqtt_prefix); g_config.mqtt.mqtt_prefix = NULL;
    sstr_free(g_config.web_password);     g_config.web_password = NULL;
    json_unmarshal_selected_gateway_config_t(in, &g_config, mask,
                                              gateway_config_t_FIELD_MASK_WORD_COUNT);
    config_unlock();

    sstr_free(in);

    /* Handle password: hash a new value, or restore if sentinel / empty */
    config_lock();
    if (!g_config.web_password)
        g_config.web_password = sstr(""); /* field absent → treat as empty → keep old hash */
    const char *new_pw_str = sstr_cstr(g_config.web_password);
    if (strcmp(new_pw_str, "***UNCHANGED***") == 0 || strlen(new_pw_str) == 0) {
        /* Client sent sentinel or empty — keep previous hash */
        sstr_free(g_config.web_password);
        g_config.web_password = prev_pw;
        prev_pw = NULL;
    } else {
        /* New plaintext password — hash it */
        char hashed[80]; /* SALT_B64_LEN(24) + "$" + HASH_B64_LEN(44) + NUL = 70 bytes */
        bool ok = utils_crypto_hash_password(new_pw_str, hashed, sizeof(hashed));
        sstr_free(g_config.web_password); /* free the plaintext from unmarshal */
        if (ok) {
            g_config.web_password = sstr(hashed);
            sstr_free(prev_pw);
        } else {
            ESP_LOGW(TAG, "Password hashing failed, keeping previous");
            g_config.web_password = prev_pw;
        }
        prev_pw = NULL;
    }
    config_unlock();

    config_mark_dirty();

    /* Apply hostname to mDNS and netif */
    config_lock();
    char hostname[64];
    strlcpy(hostname, sstr_cstr(g_config.hostname), sizeof(hostname));
    config_unlock();

    mdns_hostname_set(hostname);
    esp_netif_t *sta = wifi_manager_get_sta_netif();
    if (sta) esp_netif_set_hostname(sta, hostname);
    ESP_LOGI(TAG, "Hostname updated to: %s", hostname);

    /* Apply MQTT config */
    mqtt_apply_config();

    /* Apply radio config */
    radio_apply_config();
    ESP_LOGI(TAG, "Radio state after apply: %d", (int)radio_get_state());

    /* Apply status LED */
    status_led_apply_config();
}

static esp_err_t settings_post_handler(httpd_req_t *req)
{
    REQUIRE_AUTH(req);
    if (req->content_len <= 0 || req->content_len > 4096) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid body");
        return ESP_OK;
    }

    char *buf = malloc((size_t)req->content_len + 1);
    if (!buf) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "OOM");
        return ESP_OK;
    }
    int received = httpd_req_recv(req, buf, req->content_len);
    if (received <= 0) { free(buf); return received == 0 ? ESP_OK : ESP_FAIL; }
    buf[received] = '\0';

    apply_settings_from_buf(buf, received);
    free(buf);

    return send_settings_json(req);
}

/* ── Backup ──────────────────────────────────────────────────────────────── */

static esp_err_t backup_get_handler(httpd_req_t *req)
{
    REQUIRE_AUTH(req);
    /* Backup includes the full config with channels */
    config_lock();
    sstr_t json = sstr_new();
    json_marshal_gateway_config_t(&g_config, json);
    config_unlock();

    /* Append the Wi-Fi credentials (kept in NVS, not in config.json) so a
     * restore after a full flash erase brings the gateway back on the network.
     * Note: the backup then holds the Wi-Fi password in plain text. */
    char ssid[33] = {0}, pass[65] = {0};
    size_t len = sstr_length(json);
    if (wifi_manager_get_saved_credentials(ssid, sizeof(ssid), pass, sizeof(pass)) == ESP_OK &&
        ssid[0] && len > 0 && sstr_cstr(json)[len - 1] == '}') {
        struct wifi_credentials_t wifi;
        wifi_credentials_t_init(&wifi);
        wifi.ssid     = sstr(ssid);
        wifi.password = sstr(pass);
        sstr_t wifi_json = sstr_new();
        json_marshal_wifi_credentials_t(&wifi, wifi_json);
        wifi_credentials_t_clear(&wifi);

        sstr_t out = sstr_new();
        sstr_append_of(out, sstr_cstr(json), len - 1);
        sstr_append_cstr(out, ",\"wifi\":");
        sstr_append(out, wifi_json);
        sstr_append_cstr(out, "}");
        sstr_free(wifi_json);
        sstr_free(json);
        json = out;
    }
    memset(pass, 0, sizeof(pass));

    httpd_resp_set_type(req, "application/json");
    httpd_resp_send(req, sstr_cstr(json), (ssize_t)sstr_length(json));
    sstr_free(json);
    return ESP_OK;
}

/* ── Restore ─────────────────────────────────────────────────────────────── */

static void reboot_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(400));
    esp_restart();
}

static esp_err_t restore_post_handler(httpd_req_t *req)
{
    REQUIRE_AUTH(req);
    if (req->content_len <= 0 || req->content_len > 32768) {
        httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "invalid body");
        return ESP_OK;
    }

    /* Read the whole body: besides the config it may carry Wi-Fi credentials. */
    char *body = malloc((size_t)req->content_len + 1);
    if (!body) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "OOM");
        return ESP_OK;
    }
    int total = 0;
    while (total < req->content_len) {
        int got = httpd_req_recv(req, body + total, req->content_len - total);
        if (got <= 0) { free(body); return got == 0 ? ESP_OK : ESP_FAIL; }
        total += got;
    }
    body[total] = '\0';

    /* Wi-Fi credentials go to NVS. The "wifi" key stays in config.json, where
     * the config loader skips it; it disappears on the next config save. */
    struct backup_extras_t extras;
    backup_extras_t_init(&extras);
    sstr_t body_s = sstr_of(body, (size_t)total);
    if (json_unmarshal_backup_extras_t(body_s, &extras) == 0 && extras.has_wifi &&
        extras.wifi.ssid && sstr_length(extras.wifi.ssid) > 0) {
        const char *wpass = extras.wifi.password ? sstr_cstr(extras.wifi.password) : "";
        esp_err_t werr = wifi_manager_store_credentials(sstr_cstr(extras.wifi.ssid), wpass);
        ESP_LOGI(TAG, "Restore: Wi-Fi credentials for \"%s\" %s",
                 sstr_cstr(extras.wifi.ssid), werr == ESP_OK ? "saved" : "NOT saved");
    }
    backup_extras_t_clear(&extras);
    sstr_free(body_s);

    /* Write the config — it will be loaded on next boot. */
    FILE *f = fopen("/littlefs/config.json", "w");
    bool write_ok = f && fwrite(body, 1, (size_t)total, f) == (size_t)total;
    if (f) fclose(f);
    free(body);

    if (!write_ok) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "write failed");
        return ESP_OK;
    }

    httpd_resp_set_type(req, "application/json");
    httpd_resp_sendstr(req, "{\"ok\":true,\"rebooting\":true}");

    xTaskCreate(reboot_task, "reboot", 1024, NULL, 5, NULL);
    return ESP_OK;
}

/* ── /api/info (unauthenticated) ─────────────────────────────────────────── */

static esp_err_t info_get_handler(httpd_req_t *req)
{
    struct web_info_t info;
    web_info_t_init(&info);

    char pw[128] = {0};
    bool has_header =
        httpd_req_get_hdr_value_str(req, "X-Auth", pw, sizeof(pw)) == ESP_OK;

    config_lock();
    info.web_password_enabled = g_config.web_password_enabled;
    info.language = g_config.language;
    info.control_view = g_config.control_view;
    info.hostname = sstr_dup(g_config.hostname);
    info.chip = sstr(CONFIG_IDF_TARGET);
    if (has_header) {
        info.has_web_password_valid = 1;
        info.web_password_valid =
            utils_crypto_verify_password(pw, sstr_cstr(g_config.web_password));
    }
    config_unlock();

    const esp_app_desc_t *app_desc = esp_app_get_description();
    info.app_version      = sstr_ref(app_desc->version,      strlen(app_desc->version));
    info.app_project_name = sstr_ref(app_desc->project_name, strlen(app_desc->project_name));
    info.app_build_time   = sstr_ref(app_desc->time,         strlen(app_desc->time));
    info.app_build_date   = sstr_ref(app_desc->date,         strlen(app_desc->date));
    info.app_idf_ver      = sstr_ref(app_desc->idf_ver,      strlen(app_desc->idf_ver));
    char sha256_hex[65];
    esp_app_get_elf_sha256(sha256_hex, sizeof(sha256_hex));
    info.app_elf_sha256   = sstr_ref(sha256_hex, strlen(sha256_hex));

    sstr_t json = sstr_new();
    json_marshal_web_info_t(&info, json);
    web_info_t_clear(&info);

    httpd_resp_set_type(req, "application/json");
    httpd_resp_send(req, sstr_cstr(json), (ssize_t)sstr_length(json));
    sstr_free(json);
    return ESP_OK;
}

/* ── Early init ──────────────────────────────────────────────────────────── */

httpd_handle_t webserver_get_handle(void) { return s_server; }

void webserver_early_init(void)
{
    s_ws_mutex = xSemaphoreCreateMutex();
    for (int i = 0; i < MAX_WS_CLIENTS; i++)
        s_ws_fds[i] = -1;
}

/* ── webserver_start ─────────────────────────────────────────────────────── */

void webserver_start(void)
{
    if (s_server) return;

    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.lru_purge_enable  = true;
    config.max_uri_handlers  = 15;
    config.stack_size        = 6500;

    ESP_LOGI(TAG, "Starting HTTP server on port %d", config.server_port);
    if (httpd_start(&s_server, &config) != ESP_OK) {
        ESP_LOGE(TAG, "Failed to start HTTP server");
        return;
    }

    static const httpd_uri_t uri_root = {
        .uri = "/", .method = HTTP_GET, .handler = index_html_handler,
    };
    static const httpd_uri_t uri_js = {
        .uri = "/app.js", .method = HTTP_GET, .handler = app_js_handler,
    };
    static const httpd_uri_t uri_css = {
        .uri = "/app.css", .method = HTTP_GET, .handler = app_css_handler,
    };
    static const httpd_uri_t uri_ws = {
        .uri          = "/ws",
        .method       = HTTP_GET,
        .handler      = ws_handler,
        .is_websocket = true,
        .ws_pre_handshake_cb = ws_pre_handshake_cb,
        .ws_post_handshake_cb = ws_post_handshake_cb,
    };
    static const httpd_uri_t uri_settings_get = {
        .uri    = "/api/settings",
        .method = HTTP_GET,
        .handler = settings_get_handler,
    };
    static const httpd_uri_t uri_settings_post = {
        .uri    = "/api/settings",
        .method = HTTP_POST,
        .handler = settings_post_handler,
    };
    static const httpd_uri_t uri_hardware_presets_get = {
        .uri    = "/api/hardware_presets",
        .method = HTTP_GET,
        .handler = hardware_presets_get_handler,
    };
    static const httpd_uri_t uri_restore_post = {
        .uri    = "/api/restore",
        .method = HTTP_POST,

        .handler = restore_post_handler,
    };
    static const httpd_uri_t uri_backup_get = {
        .uri    = "/api/backup",
        .method = HTTP_GET,
        .handler = backup_get_handler,
    };
    static const httpd_uri_t uri_info_get = {
        .uri    = "/api/info",
        .method = HTTP_GET,
        .handler = info_get_handler,
    };

    httpd_register_uri_handler(s_server, &uri_root);
    httpd_register_uri_handler(s_server, &uri_js);
    httpd_register_uri_handler(s_server, &uri_css);
    httpd_register_uri_handler(s_server, &uri_ws);
    httpd_register_uri_handler(s_server, &uri_settings_get);
    httpd_register_uri_handler(s_server, &uri_settings_post);
    httpd_register_uri_handler(s_server, &uri_hardware_presets_get);
    httpd_register_uri_handler(s_server, &uri_restore_post);
    httpd_register_uri_handler(s_server, &uri_backup_get);
    httpd_register_uri_handler(s_server, &uri_info_get);

    prometheus_init(s_server);

    ESP_LOGI(TAG, "HTTP server started");
}
