import { useState } from "preact/hooks";
import { ComponentChildren } from "preact";
import { Modal } from "./ui/Modal";
import { Button } from "./ui/Button";
import { Channel } from "./channelTypes";
import {
  deviceClassLabel,
  formatLastSeen,
  formatSerial,
  isLightOrSwitch,
  makeSendCmd,
  openPercent,
} from "./channelUi";
import { m } from "./paraglide/messages.js";

interface Props {
  ch: Channel;
  onSend: (msg: object) => void;
  onClose: () => void;
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ComponentChildren;
}) {
  return (
    <section class="mb-5 last:mb-0">
      <h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-500 mb-2">{title}</h3>
      {hint && <p class="text-[13px] text-zinc-400 mb-2 leading-snug">{hint}</p>}
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="flex justify-between gap-3 py-1.5 border-b border-zinc-800 last:border-0 text-sm">
      <span class="text-zinc-400">{label}</span>
      <span class="text-zinc-100 text-right">{children}</span>
    </div>
  );
}

function Slider({
  label,
  max,
  initial,
  onSet,
}: {
  label: string;
  max: number;
  initial: number;
  onSet: (v: number) => void;
}) {
  const [v, setV] = useState(initial);
  return (
    <div class="flex items-center gap-3">
      <span class="text-sm text-zinc-300 w-24 shrink-0">{label}</span>
      <input
        type="range"
        min={0}
        max={max}
        value={v}
        onInput={(e) => setV(parseInt((e.target as HTMLInputElement).value) || 0)}
        class="flex-1 accent-blue-500"
      />
      <span class="w-12 text-right text-sm font-mono text-zinc-200">
        {v}
        {max === 100 ? "%" : ""}
      </span>
      <Button size="md" variant="primary" onClick={() => onSet(v)}>
        {m.adv_set()}
      </Button>
    </div>
  );
}

export function ChannelAdvanced({ ch, onSend, onClose }: Props) {
  const sendCmd = makeSendCmd(onSend, ch.serial);
  const twoWay = ch.proto === "2way";
  const hasTilt = twoWay && (ch.reports_tilt_support || ch.force_tilt_support);
  const lightSwitch = isLightOrSwitch(ch);
  const [feedbackPayload, setFeedbackPayload] = useState(0);

  const combos = [
    { label: m.cmd_prog(), cmd: "PROG" },
    { label: m.cmd_stop_up(), cmd: "STOP_UP" },
    { label: m.cmd_up_down(), cmd: "UP_DOWN" },
    { label: m.cmd_stop_down(), cmd: "STOP_DOWN" },
    { label: m.cmd_stop_hold(), cmd: "STOP_HOLD" },
  ];

  return (
    <Modal title={m.adv_title({ name: ch.name })} onCancel={onClose} size="lg">
      <Section title={m.adv_info()}>
        <div>
          <Row label={m.label_protocol()}>{twoWay ? "COSMO 2WAY" : "COSMO"}</Row>
          <Row label={m.form_device_class_label()}>{deviceClassLabel(ch.device_class)}</Row>
          <Row label={m.form_mqtt_name_label()}>
            <span class="font-mono">{ch.mqtt_name}</span>
          </Row>
          <Row label={m.label_serial()}>
            <span class="font-mono">{formatSerial(ch.serial)}</span>
          </Row>
          <Row label={m.label_counter()}>
            <span class="font-mono">{ch.counter}</span>
          </Row>
          {twoWay && (
            <>
              <Row label={m.adv_last_seen()}>{formatLastSeen(ch.last_seen_ts)}</Row>
              {ch.last_seen_ts > 0 && (
                <Row label={m.label_rssi()}>
                  <span class="font-mono">{ch.rssi} dBm</span>
                </Row>
              )}
            </>
          )}
        </div>
      </Section>

      {twoWay && !lightSwitch && (
        <Section title={m.adv_position()}>
          <div class="flex flex-col gap-3">
            <Slider
              label={m.cmd_set_position()}
              max={100}
              initial={openPercent(ch) ?? 0}
              onSet={(v) => sendCmd("SET_POSITION", v)}
            />
            {hasTilt && (
              <Slider
                label={m.cmd_set_tilt()}
                max={255}
                initial={0}
                onSet={(v) => sendCmd("SET_TILT", v)}
              />
            )}
          </div>
        </Section>
      )}

      {lightSwitch && (
        <Section title={m.adv_expert()}>
          <Button size="md" onClick={() => sendCmd("STOP")}>
            {m.btn_stop()}
          </Button>
        </Section>
      )}

      <Section title={m.adv_commands()} hint={m.adv_commands_hint()}>
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {combos.map((c) => (
            <Button key={c.cmd} size="md" onClick={() => sendCmd(c.cmd)}>
              {c.label}
            </Button>
          ))}
        </div>
      </Section>

      {twoWay && (
        <Section title={m.adv_queries()}>
          <div class="flex flex-wrap gap-2 items-center">
            <Button size="md" onClick={() => sendCmd("REQUEST_POSITION")}>
              {m.cmd_request_position()}
            </Button>
            <div class="flex gap-2 items-center">
              <Button size="md" onClick={() => sendCmd("REQUEST_FEEDBACK", feedbackPayload)}>
                {m.cmd_request_feedback()}
              </Button>
              <input
                type="number"
                min={0}
                max={255}
                aria-label={m.adv_payload()}
                title={m.adv_payload()}
                value={feedbackPayload}
                onInput={(e) =>
                  setFeedbackPayload(
                    Math.min(255, Math.max(0, parseInt((e.target as HTMLInputElement).value) || 0)),
                  )
                }
                class="w-20 bg-zinc-800 text-zinc-100 border border-zinc-600 rounded-lg px-2 py-2 text-sm text-center font-mono"
              />
            </div>
          </div>
        </Section>
      )}
    </Modal>
  );
}
