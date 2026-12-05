import {
  CircleAlert,
  CircleHelp,
  EllipsisVertical,
  Link2,
  LoaderCircle,
  Pencil,
  SlidersHorizontal,
  Trash2,
} from "lucide-preact";
import { Channel } from "./channelTypes";
import { ControlView } from "./AuthContext";
import { Dropdown, DropdownItem } from "./ui/Dropdown";
import { MotionButtons } from "./MotionButtons";
import { rssiToSignalIcon } from "./icons";
import {
  STATE_TEXT_CLASS,
  deviceClassIcon,
  formatLastSeen,
  isLightOrSwitch,
  isMoving,
  isUnpaired,
  makeSendCmd,
  needsAttention,
  openPercent,
  stateLabel,
} from "./channelUi";
import { m } from "./paraglide/messages.js";

export type CardAction = "program" | "edit" | "rename" | "advanced" | "delete";

interface ChannelCardProps {
  ch: Channel;
  view: ControlView;
  onSend: (msg: object) => void;
  onAction: (action: CardAction, ch: Channel) => void;
}

/** Thin bar under a partly open or moving blind (hidden when fully open/closed). */
function PositionBar({ ch }: { ch: Channel }) {
  const pct = openPercent(ch);
  const moving = isMoving(ch);
  if (!moving && (pct === null || pct === 0 || pct === 100)) return null;
  return (
    <div class="h-1 rounded-full bg-zinc-800 overflow-hidden" aria-hidden="true">
      {moving ? (
        <div class="h-full w-1/3 rounded-full bg-amber-400/70 animate-[slide_1.2s_ease-in-out_infinite]" />
      ) : (
        <div
          class="h-full rounded-full bg-blue-500 transition-[width] duration-500"
          style={{ width: `${pct}%` }}
        />
      )}
    </div>
  );
}

export function ChannelCard({ ch, view, onSend, onAction }: ChannelCardProps) {
  const advanced = view === "advanced";
  const sendCmd = makeSendCmd(onSend, ch.serial);
  const Icon = deviceClassIcon(ch.device_class);
  const lightSwitch = isLightOrSwitch(ch);
  const hasTilt = ch.proto === "2way" && (ch.reports_tilt_support || ch.force_tilt_support);
  const unpaired = isUnpaired(ch);
  const pct = openPercent(ch);
  const SignalIcon = ch.last_seen_ts ? rssiToSignalIcon(ch.rssi) : CircleHelp;

  const items: DropdownItem[] = [
    { label: m.menu_program(), icon: <Link2 size={15} />, onClick: () => onAction("program", ch) },
    advanced
      ? { label: m.menu_edit(), icon: <Pencil size={15} />, onClick: () => onAction("edit", ch) }
      : {
          label: m.menu_rename(),
          icon: <Pencil size={15} />,
          onClick: () => onAction("rename", ch),
        },
    ...(advanced
      ? [
          {
            label: m.menu_advanced(),
            icon: <SlidersHorizontal size={15} />,
            onClick: () => onAction("advanced", ch),
          },
        ]
      : []),
    {
      label: m.menu_delete(),
      icon: <Trash2 size={15} />,
      danger: true,
      onClick: () => onAction("delete", ch),
    },
  ];

  return (
    <div
      class={`rounded-xl border bg-zinc-900 p-3 flex flex-col gap-2.5 ${
        needsAttention(ch) ? "border-red-900/70" : "border-zinc-800"
      }`}
    >
      <div class="flex items-center gap-3">
        <div class="hidden min-[400px]:flex w-10 h-10 shrink-0 rounded-lg bg-zinc-800 items-center justify-center text-zinc-400">
          <Icon size={20} />
        </div>

        <div class="flex-1 min-w-0">
          <div class="font-semibold text-[15px] text-zinc-100 truncate">{ch.name}</div>
          <div class="flex items-center gap-1.5 text-[13px] min-w-0">
            <span class={`truncate ${STATE_TEXT_CLASS[ch.state]}`}>
              {ch.state === "partially_open" && pct !== null
                ? m.state_open_pct({ n: pct })
                : stateLabel(ch.state)}
            </span>
            {ch.state_type === "optimistic" && (
              <LoaderCircle
                size={12}
                class="shrink-0 text-zinc-500 animate-spin"
                aria-label={m.state_optimistic_title()}
              />
            )}
            {ch.state_type === "timed_out" && (
              <span title={m.state_timed_out_title()} class="shrink-0 text-red-400 flex">
                <CircleAlert size={13} />
              </span>
            )}
            {advanced && ch.proto === "2way" && (
              <span
                class="hidden sm:flex items-center gap-1 text-zinc-500 shrink-0 ml-auto"
                title={m.card_last_seen({ time: formatLastSeen(ch.last_seen_ts) })}
              >
                <SignalIcon size={12} />
                {ch.last_seen_ts ? formatLastSeen(ch.last_seen_ts) : m.card_no_reply()}
              </span>
            )}
          </div>
        </div>

        <MotionButtons sendCmd={sendCmd} lightSwitch={lightSwitch} tilt={advanced && hasTilt} />

        <Dropdown
          trigger={<EllipsisVertical size={18} />}
          items={items}
          label={m.card_menu()}
          large
          testId="card-menu"
        />
      </div>

      {unpaired ? (
        <div class="flex items-center gap-2 rounded-lg bg-blue-950/50 border border-blue-900/60 px-3 py-2 text-[13px] text-blue-200">
          <Link2 size={14} class="shrink-0" />
          <span class="flex-1">{m.card_not_paired()}</span>
          <button
            type="button"
            onClick={() => onAction("program", ch)}
            class="shrink-0 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-[13px] font-medium px-3 py-1 border-0 cursor-pointer"
          >
            {m.card_pair()}
          </button>
        </div>
      ) : (
        !lightSwitch && ch.proto === "2way" && <PositionBar ch={ch} />
      )}
    </div>
  );
}
