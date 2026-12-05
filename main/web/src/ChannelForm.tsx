import { useEffect, useRef, useState } from "preact/hooks";
import { ComponentChildren } from "preact";
import { X, Plus, Radio } from "lucide-preact";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { Channel, DeviceClass, DEVICE_CLASS_OPTIONS, toMqttName } from "./channelTypes";
import { deviceClassLabel, formatSerial } from "./channelUi";
import { PacketInfo } from "./wsTypes";
import { m } from "./paraglide/messages.js";

// cosmo_cmd_t values for motion commands
const MOTION_CMDS = new Set([1, 2, 4]); // STOP=1, UP=2, DOWN=4

const inputCls =
  "w-full bg-zinc-800 text-zinc-100 border border-zinc-600 focus:border-blue-500 outline-none rounded-lg px-3 py-2 text-[15px]";

export interface ChannelFormData {
  name: string;
  proto: "1way" | "2way";
  device_class: DeviceClass;
  mqtt_name: string;
  force_tilt_support: boolean;
  bidirectional_feedback: boolean;
  feedback_timeout_s: number;
  external_remotes: number[];
}

interface ChannelFormProps {
  channel: Channel;
  onSubmit: (data: ChannelFormData) => void;
  onCancel: () => void;
  /** Latest packet_rx from the WebSocket — used for the add-remote listening mode */
  lastPacketRx?: PacketInfo | null;
}

function Field({
  label,
  htmlFor,
  hint,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  children: ComponentChildren;
}) {
  return (
    <div>
      <label class="block text-sm text-zinc-300 mb-1.5" for={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <p class="text-[13px] text-zinc-500 mt-1.5 leading-snug">{hint}</p>}
    </div>
  );
}

function Check({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <label class="flex items-center gap-2.5 text-[15px] text-zinc-200 cursor-pointer select-none">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange((e.target as HTMLInputElement).checked)}
        class="w-4 h-4 accent-blue-500"
      />
      {label}
    </label>
  );
}

/** Edit dialog for a channel (advanced view). */
export function ChannelForm({ channel, onSubmit, onCancel, lastPacketRx }: ChannelFormProps) {
  const [name, setName] = useState(channel.name);
  const [proto, setProto] = useState<"1way" | "2way">(channel.proto);
  const [forceTilt, setForceTilt] = useState(channel.force_tilt_support);
  const [bidirFeedback, setBidirFeedback] = useState(channel.bidirectional_feedback);
  const [feedbackTimeout, setFeedbackTimeout] = useState(channel.feedback_timeout_s);
  const [deviceClass, setDeviceClass] = useState<DeviceClass>(channel.device_class);
  const [mqttName, setMqttName] = useState(channel.mqtt_name || toMqttName(channel.name));
  const [externalRemotes, setExternalRemotes] = useState<number[]>(channel.external_remotes ?? []);
  const [listenMode, setListenMode] = useState(false);
  const prevPacketRxRef = useRef<PacketInfo | null | undefined>(undefined);

  useEffect(() => {
    if (!listenMode || !lastPacketRx) return;
    if (lastPacketRx === prevPacketRxRef.current) return;
    prevPacketRxRef.current = lastPacketRx;

    if (!lastPacketRx.valid || lastPacketRx.serial === undefined) return;
    if (!MOTION_CMDS.has(lastPacketRx.cmd ?? -1)) return;
    if (lastPacketRx.serial === channel.serial) return;
    if (externalRemotes.includes(lastPacketRx.serial)) return;

    setExternalRemotes((prev) => [...prev, lastPacketRx.serial!]);
    setListenMode(false);
  }, [lastPacketRx, listenMode, externalRemotes, channel]);

  const handleSubmit = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onSubmit({
      name: trimmed,
      proto,
      device_class: deviceClass,
      mqtt_name: mqttName.trim() || toMqttName(trimmed),
      force_tilt_support: forceTilt,
      bidirectional_feedback: bidirFeedback,
      feedback_timeout_s: feedbackTimeout,
      external_remotes: externalRemotes,
    });
  };

  return (
    <Modal
      title={m.form_edit_channel({ name: channel.name })}
      onCancel={onCancel}
      onOk={handleSubmit}
      okLabel={m.form_save()}
      okDisabled={!name.trim()}
      size="lg"
    >
      <div class="flex flex-col gap-4">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-500">
          {m.form_section_basic()}
        </h3>
        <Field label={m.form_channel_name_label()} htmlFor="edit-name">
          <input
            id="edit-name"
            type="text"
            value={name}
            maxLength={32}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
            class={inputCls}
          />
        </Field>

        <div class="flex flex-col gap-4">
          <Field label={m.form_protocol_label()} htmlFor="edit-proto">
            <select
              id="edit-proto"
              value={proto}
              onChange={(e) => setProto((e.target as HTMLSelectElement).value as "1way" | "2way")}
              class={inputCls}
            >
              <option value="2way">{m.wiz_type_2way_title()}</option>
              <option value="1way">{m.wiz_type_1way_title()}</option>
            </select>
          </Field>
          <Field label={m.form_device_class_label()} htmlFor="edit-class">
            <select
              id="edit-class"
              value={deviceClass}
              onChange={(e) => setDeviceClass((e.target as HTMLSelectElement).value as DeviceClass)}
              class={inputCls}
            >
              {DEVICE_CLASS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {deviceClassLabel(o.value)}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <Field label={m.form_mqtt_name_label()} htmlFor="edit-mqtt">
          <input
            id="edit-mqtt"
            type="text"
            placeholder="mqtt_name"
            value={mqttName}
            maxLength={63}
            onInput={(e) => setMqttName((e.target as HTMLInputElement).value)}
            class={`${inputCls} font-mono`}
          />
        </Field>

        <h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-500 mt-2">
          {m.form_section_comm()}
        </h3>
        <Check
          checked={bidirFeedback}
          onChange={setBidirFeedback}
          label={m.form_bidirectional_feedback()}
        />
        <div class={!bidirFeedback ? "opacity-40 pointer-events-none" : ""}>
          <Field label={m.form_feedback_timeout_label()} htmlFor="edit-timeout">
            <input
              id="edit-timeout"
              type="number"
              min={0}
              max={3600}
              disabled={!bidirFeedback}
              value={feedbackTimeout}
              onInput={(e) =>
                setFeedbackTimeout(
                  Math.min(3600, Math.max(0, parseInt((e.target as HTMLInputElement).value) || 0)),
                )
              }
              class={`${inputCls} max-w-[10rem]`}
            />
          </Field>
        </div>
        {proto === "2way" && (
          <Check checked={forceTilt} onChange={setForceTilt} label={m.form_force_tilt()} />
        )}

        <h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-500 mt-2">
          {m.form_external_remotes_label()}
        </h3>
        <p class="text-[13px] text-zinc-400 -mt-2 leading-snug">{m.form_external_remotes_hint()}</p>

        {externalRemotes.length > 0 && (
          <div class="flex flex-col gap-1">
            {externalRemotes.map((serial) => (
              <div
                key={serial}
                class="flex items-center justify-between bg-zinc-800 rounded-lg px-3 py-2 text-sm font-mono"
              >
                <span class="text-zinc-300">{formatSerial(serial)}</span>
                <button
                  type="button"
                  onClick={() => setExternalRemotes((prev) => prev.filter((s) => s !== serial))}
                  class="text-zinc-500 hover:text-red-400 transition-colors cursor-pointer bg-transparent border-0 p-1 flex items-center"
                  title={m.form_remove_remote()}
                  aria-label={m.form_remove_remote()}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
          </div>
        )}

        {listenMode ? (
          <div class="flex flex-col gap-2">
            <div class="flex items-center gap-2 text-sm text-amber-300 bg-amber-950 border border-amber-800 rounded-lg px-3 py-2">
              <Radio size={15} class="shrink-0 animate-pulse" />
              {m.form_listen_hint()}
            </div>
            <Button size="md" onClick={() => setListenMode(false)}>
              {m.cancel()}
            </Button>
          </div>
        ) : (
          <Button
            size="md"
            onClick={() => {
              prevPacketRxRef.current = lastPacketRx;
              setListenMode(true);
            }}
            class="flex items-center justify-center gap-1.5"
          >
            <Plus size={15} /> {m.form_add_remote()}
          </Button>
        )}
      </div>
    </Modal>
  );
}
