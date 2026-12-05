import { useContext, useState } from "preact/hooks";
import { Blinds, Plus, Settings } from "lucide-preact";
import { ParaglideMessage } from "@inlang/paraglide-js-react";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { AuthContext } from "./AuthContext";
import { CardAction, ChannelCard } from "./ChannelCard";
import { ChannelForm, ChannelFormData } from "./ChannelForm";
import { ChannelWizard } from "./ChannelWizard";
import { ChannelAdvanced } from "./ChannelAdvanced";
import { RadioStatus, PacketInfo } from "./wsTypes";
import { Channel } from "./channelTypes";
import { formatSerial, isMoving, needsAttention } from "./channelUi";
import { m } from "./paraglide/messages.js";

/* Re-export Channel type so existing imports in App.tsx / wsTypes.ts work */
export type { Channel };
export { DEVICE_CLASS_OPTIONS, toMqttName } from "./channelTypes";

interface ChannelsProps {
  channels: Channel[];
  onSend: (msg: object) => void;
  radioStatus: RadioStatus | null;
  onGoToSettings: () => void;
  lastPacketRx: PacketInfo | null;
}

type Dialog = { kind: "add" } | { kind: CardAction; serial: number } | null;

function RenameDialog({
  ch,
  onSend,
  onClose,
}: {
  ch: Channel;
  onSend: (msg: object) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(ch.name);
  const save = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    // Keep the MQTT name (= the Home Assistant entity) and the external remotes:
    // the gateway would otherwise derive a new MQTT name and clear the remotes.
    onSend({
      cmd: "update_channel",
      serial: ch.serial,
      name: trimmed,
      mqtt_name: ch.mqtt_name,
      external_remotes: ch.external_remotes ?? [],
    });
    onClose();
  };
  return (
    <Modal
      title={m.rename_title()}
      onCancel={onClose}
      onOk={save}
      okLabel={m.form_save()}
      okDisabled={!name.trim()}
    >
      <label class="block text-sm text-zinc-300 mb-1.5" for="rename-input">
        {m.form_channel_name_label()}
      </label>
      <input
        id="rename-input"
        type="text"
        autoFocus
        value={name}
        maxLength={32}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => e.key === "Enter" && save()}
        class="w-full bg-zinc-800 text-zinc-100 border border-zinc-600 focus:border-blue-500 outline-none rounded-lg px-3 py-2.5 text-[15px]"
      />
    </Modal>
  );
}

export function Channels({
  channels,
  onSend,
  radioStatus,
  onGoToSettings,
  lastPacketRx,
}: ChannelsProps) {
  const { controlView: view } = useContext(AuthContext);
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);

  const dialogCh =
    dialog && dialog.kind !== "add" ? channels.find((c) => c.serial === dialog.serial) : undefined;

  if (radioStatus === "not_configured") {
    return (
      <div class="flex flex-col h-full p-4 items-center justify-center text-center gap-3">
        <Settings size={32} class="text-zinc-600" />
        <p class="text-zinc-400 text-sm leading-relaxed">
          {m.radio_not_configured()}
          <br />
          {m.radio_not_configured_hint()}
        </p>
        <Button
          size="lg"
          variant="primary"
          onClick={onGoToSettings}
          class="flex items-center gap-1.5"
        >
          <Settings size={15} /> {m.open_settings()}
        </Button>
      </div>
    );
  }

  const openCount = channels.filter(
    (c) => c.state === "open" || c.state === "partially_open",
  ).length;
  const movingCount = channels.filter(isMoving).length;
  const attentionCount = channels.filter(needsAttention).length;

  return (
    <div class="flex flex-col h-full overflow-y-auto">
      <div class="w-full max-w-6xl mx-auto p-3 md:p-5">
        {/* Header */}
        <div class="flex items-center gap-3 mb-3 md:mb-4">
          <div class="flex-1 min-w-0">
            <h1 class="text-lg md:text-xl font-semibold text-zinc-100">{m.channels_header()}</h1>
            {channels.length > 0 && (
              <div class="flex flex-wrap gap-x-3 gap-y-0.5 text-[13px] text-zinc-500">
                <span>{m.summary_open({ n: openCount })}</span>
                {movingCount > 0 && (
                  <span class="text-amber-300">{m.summary_moving({ n: movingCount })}</span>
                )}
                {attentionCount > 0 && (
                  <span class="text-red-400">{m.summary_attention({ n: attentionCount })}</span>
                )}
              </div>
            )}
          </div>
          <Button
            size="lg"
            variant="primary"
            onClick={() => setDialog({ kind: "add" })}
            class="flex items-center gap-1.5 shrink-0"
          >
            <Plus size={17} /> {m.channel_new()}
          </Button>
        </div>

        {/* Empty state */}
        {channels.length === 0 && (
          <div class="flex flex-col items-center text-center gap-3 mt-12 text-zinc-500">
            <Blinds size={40} class="text-zinc-700" />
            <p class="text-[15px] text-zinc-400">{m.channels_empty()}</p>
            <p class="text-sm">
              <ParaglideMessage
                message={m.channels_empty_hint}
                inputs={{}}
                markup={{
                  strong: ({ children }) => <strong class="text-zinc-300">{children}</strong>,
                }}
              />
            </p>
          </div>
        )}

        {/* Cards */}
        <div class="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-2.5 md:gap-3">
          {channels.map((ch) => (
            <ChannelCard
              key={ch.serial}
              ch={ch}
              view={view}
              onSend={onSend}
              onAction={(kind, c) => setDialog({ kind, serial: c.serial })}
            />
          ))}
        </div>
      </div>

      {/* Dialogs */}
      {dialog?.kind === "add" && (
        <ChannelWizard
          mode="add"
          view={view}
          channels={channels}
          onSend={onSend}
          onDelete={(c) => setDialog({ kind: "delete", serial: c.serial })}
          onClose={close}
        />
      )}
      {dialog?.kind === "program" && dialogCh && (
        <ChannelWizard
          mode="program"
          view={view}
          channel={dialogCh}
          channels={channels}
          onSend={onSend}
          onDelete={(c) => setDialog({ kind: "delete", serial: c.serial })}
          onClose={close}
        />
      )}
      {dialog?.kind === "edit" && dialogCh && (
        <ChannelForm
          channel={dialogCh}
          lastPacketRx={lastPacketRx}
          onCancel={close}
          onSubmit={(data: ChannelFormData) => {
            onSend({ cmd: "update_channel", serial: dialogCh.serial, ...data });
            close();
          }}
        />
      )}
      {dialog?.kind === "rename" && dialogCh && (
        <RenameDialog ch={dialogCh} onSend={onSend} onClose={close} />
      )}
      {dialog?.kind === "advanced" && dialogCh && (
        <ChannelAdvanced ch={dialogCh} onSend={onSend} onClose={close} />
      )}
      {dialog?.kind === "delete" && dialogCh && (
        <Modal
          title={m.delete_channel_title()}
          okLabel={m.delete()}
          okVariant="danger"
          onOk={() => {
            onSend({ cmd: "delete_channel", serial: dialogCh.serial });
            close();
          }}
          onCancel={close}
        >
          <p class="text-[15px] font-medium text-zinc-100 mb-2">{dialogCh.name}</p>
          <p class="text-sm text-zinc-300 leading-relaxed">{m.delete_channel_warning()}</p>
          {view === "advanced" && (
            <p class="text-xs text-zinc-500 mt-2">
              {m.delete_channel_serial_prefix()}{" "}
              <span class="font-mono">{formatSerial(dialogCh.serial)}</span>
            </p>
          )}
        </Modal>
      )}
    </div>
  );
}
