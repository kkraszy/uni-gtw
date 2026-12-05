#include "radio.h"
#include "radio_ops.h"
#include "cc1101.h"
#include "sx1262.h"
#include "config.h"
#include "cosmo/cosmo.h"
#include "hardware_presets.h"
#include "status_led.h"
#include "webserver.h"
#include "channel.h"
#include "prometheus.h"

#include <string.h>
#include <stdio.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_log.h"

static const char *TAG = "radio";

/* ── Event queue ─────────────────────────────────────────────────────────── */

typedef enum {
    RADIO_EVT_RX,    /* IRQ edge on gpio_gdo0: packet ready */
    RADIO_EVT_TX,    /* TX command from application task    */
    RADIO_EVT_STOP,  /* Graceful shutdown signal            */
} radio_evt_type_t;

typedef struct {
    radio_evt_type_t type;
    cosmo_packet_t   pkt;   /* populated for RADIO_EVT_TX */
} radio_evt_t;

/* One command takes ~1.3 s of air time (4 frames, 400 ms apart). With 8 slots
 * a burst of 14 commands from a Home Assistant cover group overflowed the
 * queue after ~9 commands and the rest were dropped silently. RX IRQ events
 * share this queue too, and moving motors send feedback during the burst. */
#define RADIO_QUEUE_DEPTH 48

/* Listen between consecutive commands so motor feedback (e.g. the reply of
 * the motor that has just been commanded) is not hidden by our next TX. */
#define RADIO_TX_GAP_MS 250

static QueueHandle_t     s_radio_queue       = NULL;
static TaskHandle_t      s_radio_task_handle = NULL;
static SemaphoreHandle_t s_stop_sem          = NULL;
static int               s_active_irq_gpio   = -1;
static bool              s_initialized       = false;
static bool              s_isr_installed     = false;
static radio_state_t     s_radio_state       = RADIO_STATE_NOT_CONFIGURED;

static const radio_ops_t *s_ops = NULL;

/* Snapshot of the config that is currently running in hardware */
static struct hardware_config_t s_active_cfg;

static bool hardware_config_equal(const struct hardware_config_t *lhs,
                                  const struct hardware_config_t *rhs)
{
    return lhs->enabled == rhs->enabled &&
           lhs->type == rhs->type &&
           lhs->gpio_miso == rhs->gpio_miso &&
           lhs->gpio_mosi == rhs->gpio_mosi &&
           lhs->gpio_sck == rhs->gpio_sck &&
           lhs->gpio_csn == rhs->gpio_csn &&
           lhs->gpio_gdo0 == rhs->gpio_gdo0 &&
           lhs->gpio_rst == rhs->gpio_rst &&
           lhs->gpio_busy == rhs->gpio_busy &&
           lhs->gpio_pa_enable == rhs->gpio_pa_enable &&
           lhs->spi_freq_hz == rhs->spi_freq_hz &&
           lhs->tcxo_mv == rhs->tcxo_mv;
}

/* ── ISR ─────────────────────────────────────────────────────────────────── */

static void IRAM_ATTR radio_irq_isr(void *arg)
{
    radio_evt_t evt = { .type = RADIO_EVT_RX };
    BaseType_t woken = pdFALSE;
    xQueueSendFromISR(s_radio_queue, &evt, &woken);
    portYIELD_FROM_ISR(woken);
}

/* ── Binary dump helper ──────────────────────────────────────────────────── */

static void bytes_to_bin(const uint8_t *data, int len, char *out)
{
    int n = 0;
    for (int i = 0; i < len; i++) {
        if (i > 0) out[n++] = ' ';
        for (int b = 7; b >= 0; b--)
            out[n++] = ((data[i] >> b) & 1) ? '1' : '0';
    }
    out[n] = '\0';
}

/* ── RX handling ─────────────────────────────────────────────────────────── */

static void radio_handle_rx(void)
{
    uint8_t  buf[COSMO_RAW_PACKET_LEN];
    int8_t   rssi_dbm    = 0;
    int16_t  freq_off_khz = 0;

    esp_err_t err = s_ops->handle_rx_irq(buf, COSMO_RAW_PACKET_LEN,
                                         &rssi_dbm, &freq_off_khz);
    if (err != ESP_OK) return;  /* driver already reset RX internally */
    prometheus_inc_rx_total();

    char bin[COSMO_RAW_PACKET_LEN * 9];
    bytes_to_bin(buf, COSMO_RAW_PACKET_LEN, bin);
    gtw_console_log("RX BIN: %s", bin);

    cosmo_raw_packet_t raw;
    memcpy(raw.data, buf, COSMO_RAW_PACKET_LEN);
    raw.rssi = rssi_dbm;

    cosmo_packet_t pkt;
    esp_err_t decode_err = cosmo_decode(&raw, &pkt);
    if (decode_err == ESP_OK) {
        char pkt_str[256];
        cosmo_packet_to_str(&pkt, pkt_str, sizeof(pkt_str));
        gtw_console_log("PKT %s freq_off=%+d kHz", pkt_str, (int)freq_off_khz);
        channel_update_from_packet(&pkt);
        status_led_on_rx();
        if (pkt.proto == PROTO_COSMO_2WAY)
            prometheus_inc_rx_2way();
        else
            prometheus_inc_rx_1way();
    } else {
        gtw_console_log("RADIO: bad pkt  rssi=%d dBm", (int)rssi_dbm);
        prometheus_inc_rx_malformed();
    }
    webserver_ws_broadcast_packet(false, buf, COSMO_RAW_PACKET_LEN,
                                  decode_err == ESP_OK,
                                  decode_err == ESP_OK ? &pkt : NULL);
}

/* ── TX handling ─────────────────────────────────────────────────────────── */

static void radio_do_tx(const cosmo_packet_t *pkt)
{
    int total = 1 + (int)pkt->repeat;
    status_led_on_tx();

    cosmo_raw_packet_t raw;
    bool aborted = false;
    for (int i = 0; i < total && !aborted; i++) {
        if (i > 0) {
            /* Interruptible 400 ms inter-repeat delay: poll every 10 ms so a
             * new command for the same channel with a different cmd can abort
             * the remaining repeats immediately. */
            radio_evt_t peek_evt;
            for (int tick = 0; tick < 40; tick++) {
                vTaskDelay(pdMS_TO_TICKS(10));
                if (xQueuePeek(s_radio_queue, &peek_evt, 0) == pdTRUE &&
                    peek_evt.type == RADIO_EVT_TX &&
                    peek_evt.pkt.serial == pkt->serial &&
                    peek_evt.pkt.cmd != pkt->cmd) {
                    gtw_console_log("RADIO: TX aborted (new cmd for same channel)");
                    aborted = true;
                    break;
                }
            }
            if (aborted) break;
        }

        cosmo_encode(pkt, &raw);

        char bin[COSMO_RAW_PACKET_LEN * 9];
        bytes_to_bin(raw.data, COSMO_RAW_PACKET_LEN, bin);
        gtw_console_log("TX BIN [%d/%d]: %s", i + 1, total, bin);

        s_ops->enter_idle();
        s_ops->set_channel(pkt->proto == PROTO_COSMO_2WAY ? 1 : 0);
        s_ops->transmit(raw.data, COSMO_RAW_PACKET_LEN);
    }

    s_ops->enter_rx();

    char pkt_str[128];
    cosmo_packet_to_str(pkt, pkt_str, sizeof(pkt_str));
    gtw_console_log("RADIO: TX x%d  %s", total, pkt_str);

    webserver_ws_broadcast_packet(true, raw.data, COSMO_RAW_PACKET_LEN, true, pkt);
}

/* ── Radio task ──────────────────────────────────────────────────────────── */

static void radio_task(void *arg)
{
    radio_evt_t evt;
    TickType_t last_tx_end = 0;
    bool       had_tx      = false;
    while (1) {
        if (xQueueReceive(s_radio_queue, &evt, portMAX_DELAY) != pdTRUE)
            continue;

        switch (evt.type) {
        case RADIO_EVT_RX:
            radio_handle_rx();
            break;
        case RADIO_EVT_TX: {
            if (had_tx) {
                TickType_t gap     = pdMS_TO_TICKS(RADIO_TX_GAP_MS);
                TickType_t elapsed = xTaskGetTickCount() - last_tx_end;
                /* Handle RX events that arrive during the gap. */
                while (elapsed < gap) {
                    radio_evt_t rx_evt;
                    if (xQueuePeek(s_radio_queue, &rx_evt, gap - elapsed) == pdTRUE &&
                        rx_evt.type == RADIO_EVT_RX &&
                        xQueueReceive(s_radio_queue, &rx_evt, 0) == pdTRUE) {
                        radio_handle_rx();
                    } else if (xQueuePeek(s_radio_queue, &rx_evt, 0) == pdTRUE &&
                               rx_evt.type != RADIO_EVT_RX) {
                        /* Next item is TX/STOP: just wait out the gap. */
                        vTaskDelay(gap - elapsed);
                    }
                    elapsed = xTaskGetTickCount() - last_tx_end;
                }
            }
            radio_do_tx(&evt.pkt);
            last_tx_end = xTaskGetTickCount();
            had_tx      = true;
            break;
        }
        case RADIO_EVT_STOP:
            ESP_LOGI(TAG, "Radio task stopping");
            if (s_stop_sem) xSemaphoreGive(s_stop_sem);
            vTaskDelete(NULL);
            return; /* unreachable */
        }
    }
}

/* ── Internal init / deinit ──────────────────────────────────────────────── */

static void radio_do_deinit(void)
{
    if (!s_initialized) return;

    /* Remove ISR first so no new RX events enter the queue */
    if (s_active_irq_gpio >= 0) {
        gpio_isr_handler_remove(s_active_irq_gpio);
        s_active_irq_gpio = -1;
    }

    /* Signal task to stop and wait for it to acknowledge */
    if (s_radio_queue && s_radio_task_handle) {
        s_stop_sem = xSemaphoreCreateBinary();
        radio_evt_t stop = { .type = RADIO_EVT_STOP };
        if (xQueueSend(s_radio_queue, &stop, pdMS_TO_TICKS(500)) == pdTRUE && s_stop_sem)
            xSemaphoreTake(s_stop_sem, pdMS_TO_TICKS(5000));
        if (s_stop_sem) { vSemaphoreDelete(s_stop_sem); s_stop_sem = NULL; }
        s_radio_task_handle = NULL;
    }

    if (s_radio_queue) { vQueueDelete(s_radio_queue); s_radio_queue = NULL; }

    if (s_ops) {
        s_ops->deinit();
        s_ops = NULL;
    }

    if (s_active_cfg.gpio_pa_enable >= 0) {
        gpio_reset_pin(s_active_cfg.gpio_pa_enable);
        ESP_LOGI(TAG, "PA enable GPIO %d reset", s_active_cfg.gpio_pa_enable);
    }

    spi_bus_free(SPI2_HOST);

    s_initialized = false;
    s_radio_state = RADIO_STATE_NOT_CONFIGURED;
    hardware_config_t_clear(&s_active_cfg);
    ESP_LOGI(TAG, "Radio deinitialized");
}

static esp_err_t radio_do_init(const struct hardware_config_t *hw)
{
    if (!hw->enabled) {
        ESP_LOGI(TAG, "Radio not enabled in config, skipping init");
        s_radio_state = RADIO_STATE_NOT_CONFIGURED;
        return ESP_ERR_NOT_SUPPORTED;
    }

    s_radio_queue = xQueueCreate(RADIO_QUEUE_DEPTH, sizeof(radio_evt_t));
    if (!s_radio_queue) {
        ESP_LOGE(TAG, "Failed to create radio queue");
        return ESP_ERR_NO_MEM;
    }

    /* ── SPI bus (owned by radio.c for the lifetime of this init) ── */
    spi_bus_config_t buscfg = {
        .sclk_io_num   = hw->gpio_sck,
        .mosi_io_num   = hw->gpio_mosi,
        .miso_io_num   = hw->gpio_miso,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
    };
    esp_err_t err = spi_bus_initialize(SPI2_HOST, &buscfg, SPI_DMA_CH_AUTO);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "spi_bus_initialize failed: %s", esp_err_to_name(err));
        vQueueDelete(s_radio_queue);
        s_radio_queue = NULL;
        s_radio_state = RADIO_STATE_ERROR;
        return err;
    }

    /* ── PA enable GPIO (optional, driven high before driver init) ── */
    if (hw->gpio_pa_enable >= 0) {
        gpio_reset_pin(hw->gpio_pa_enable);
        gpio_set_direction(hw->gpio_pa_enable, GPIO_MODE_OUTPUT);
        gpio_set_level(hw->gpio_pa_enable, 1);
        ESP_LOGI(TAG, "PA enable GPIO %d driven high", hw->gpio_pa_enable);
    }

    /* ── Select driver ── */
    s_ops = (hw->type == radio_type_t_sx1262) ? sx1262_get_ops() : cc1101_get_ops();

    err = s_ops->init(hw, SPI2_HOST);
    if (err != ESP_OK) {
        s_ops = NULL;
        vQueueDelete(s_radio_queue);
        s_radio_queue = NULL;
        spi_bus_free(SPI2_HOST);
        s_radio_state = RADIO_STATE_ERROR;
        return err;
    }

    /* ── Install GPIO ISR service (idempotent) ── */
    if (!s_isr_installed) {
        gpio_install_isr_service(0);
        s_isr_installed = true;
    }
    s_active_irq_gpio = hw->gpio_gdo0;
    gpio_isr_handler_add(s_active_irq_gpio, radio_irq_isr, NULL);

    xTaskCreate(radio_task, "radio", 4096, NULL, 10, &s_radio_task_handle);
    hardware_config_t_copy(&s_active_cfg, hw);
    s_initialized   = true;
    s_radio_state   = RADIO_STATE_OK;
    ESP_LOGI(TAG, "Radio initialised, entering RX");
    radio_update_channel_hopping_mode();
    return ESP_OK;
}

/* ── Channel hopping mode ────────────────────────────────────────────────── */

void radio_update_channel_hopping_mode(void)
{
    if (!s_initialized || !s_ops) return;
    bool has_1way = false, has_2way = false;
    config_lock();
    for (int i = 0; i < g_config.channels_len; i++) {
        if (sstr_compare_c(g_config.channels[i].proto, "2way") == 0)
            has_2way = true;
        else
            has_1way = true;
    }
    config_unlock();
    radio_channel_hopping_mode_t mode =
        (has_1way && has_2way) ? RADIO_HOP_ENABLED :
        has_2way               ? RADIO_HOP_CHANNEL_1 :
                                 RADIO_HOP_CHANNEL_0; /* also for zero channels */
    s_ops->set_channel_hopping_mode(mode);
}

/* ── Public API ──────────────────────────────────────────────────────────── */

radio_state_t radio_get_state(void)
{
    return s_radio_state;
}

esp_err_t radio_init(void)
{
    hardware_preset_resolved_t resolved;
    config_lock();
    hardware_presets_resolve(&resolved, &g_config);
    config_unlock();
    return radio_do_init(&resolved.hardware);
}

esp_err_t radio_apply_config(void)
{
    hardware_preset_resolved_t resolved;
    config_lock();
    hardware_presets_resolve(&resolved, &g_config);
    config_unlock();

    if (hardware_config_equal(&s_active_cfg, &resolved.hardware)) {
        ESP_LOGI(TAG, "Radio config unchanged, skipping reinit");
        return s_initialized ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
    }

    ESP_LOGI(TAG, "Radio config changed, reinitializing");
    radio_do_deinit();
    return radio_do_init(&resolved.hardware);
}

esp_err_t radio_deinit(void)
{
    radio_do_deinit();
    return ESP_OK;
}

esp_err_t radio_request_tx(const cosmo_packet_t *pkt)
{
    if (!s_initialized || !s_radio_queue) return ESP_ERR_INVALID_STATE;
    radio_evt_t evt = { .type = RADIO_EVT_TX, .pkt = *pkt };
    if (xQueueSend(s_radio_queue, &evt, pdMS_TO_TICKS(100)) != pdTRUE) {
        ESP_LOGW(TAG, "TX queue full, command dropped (serial=0x%08X)",
                 (unsigned)pkt->serial);
        gtw_console_log("RADIO: TX queue full, command dropped");
        return ESP_ERR_TIMEOUT;
    }
    return ESP_OK;
}
