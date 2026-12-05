import {
  ChevronDown,
  ChevronUp,
  Power,
  PowerOff,
  RotateCcw,
  RotateCw,
  Square,
} from "lucide-preact";
import { ComponentChildren } from "preact";
import { SendCmd } from "./channelUi";
import { m } from "./paraglide/messages.js";

function MotionButton({
  onClick,
  title,
  tone,
  large,
  children,
}: {
  onClick: () => void;
  title: string;
  tone: "up" | "stop" | "down";
  large?: boolean;
  children: ComponentChildren;
}) {
  const toneCls =
    tone === "stop"
      ? "bg-zinc-800 hover:bg-zinc-600 active:bg-zinc-500 text-zinc-300"
      : "bg-zinc-800 hover:bg-blue-600 active:bg-blue-500 text-zinc-100";
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      class={`${large ? "w-16 h-14" : "w-11 h-11"} shrink-0 flex items-center justify-center rounded-xl border border-zinc-700 cursor-pointer transition-colors select-none ${toneCls}`}
    >
      {children}
    </button>
  );
}

interface MotionButtonsProps {
  sendCmd: SendCmd;
  /** Light / switch channels get on/off instead of up/stop/down. */
  lightSwitch?: boolean;
  tilt?: boolean;
  large?: boolean;
}

/** Up / stop / down (or on / off) buttons for one channel. */
export function MotionButtons({ sendCmd, lightSwitch, tilt, large }: MotionButtonsProps) {
  const icon = large ? 26 : 22;
  if (lightSwitch) {
    return (
      <div class="flex gap-1.5">
        <MotionButton
          onClick={() => sendCmd("UP")}
          title={m.btn_power_on()}
          tone="up"
          large={large}
        >
          <Power size={icon - 4} />
        </MotionButton>
        <MotionButton
          onClick={() => sendCmd("DOWN")}
          title={m.btn_power_off()}
          tone="down"
          large={large}
        >
          <PowerOff size={icon - 4} />
        </MotionButton>
      </div>
    );
  }
  return (
    <div class="flex gap-1.5">
      {tilt && (
        <MotionButton
          onClick={() => sendCmd("TILT_DECREASE")}
          title={m.btn_tilt_decrease()}
          tone="stop"
          large={large}
        >
          <RotateCcw size={icon - 6} />
        </MotionButton>
      )}
      <MotionButton onClick={() => sendCmd("UP")} title={m.btn_up()} tone="up" large={large}>
        <ChevronUp size={icon + 2} />
      </MotionButton>
      <MotionButton onClick={() => sendCmd("STOP")} title={m.btn_stop()} tone="stop" large={large}>
        <Square size={icon - 8} fill="currentColor" />
      </MotionButton>
      <MotionButton onClick={() => sendCmd("DOWN")} title={m.btn_down()} tone="down" large={large}>
        <ChevronDown size={icon + 2} />
      </MotionButton>
      {tilt && (
        <MotionButton
          onClick={() => sendCmd("TILT_INCREASE")}
          title={m.btn_tilt_increase()}
          tone="stop"
          large={large}
        >
          <RotateCw size={icon - 6} />
        </MotionButton>
      )}
    </div>
  );
}
