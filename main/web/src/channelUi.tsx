import {
  AppWindow,
  Blinds,
  Box,
  DoorClosed,
  EyeOff,
  Fence,
  Lightbulb,
  ToggleRight,
  Umbrella,
  Warehouse,
  Wind,
  type LucideIcon,
} from "lucide-preact";
import { Channel, ChannelState, DeviceClass } from "./channelTypes";
import { m } from "./paraglide/messages.js";

export function stateLabel(state: ChannelState): string {
  switch (state) {
    case "unknown":
      return m.state_unknown();
    case "closing":
      return m.state_closing();
    case "closed":
      return m.state_closed();
    case "opening":
      return m.state_opening();
    case "open":
      return m.state_open();
    case "comfort":
      return m.state_comfort();
    case "partially_open":
      return m.state_partially_open();
    case "obstruction":
      return m.state_obstruction();
    case "in_motion":
      return m.state_in_motion();
  }
}

/** Text colour for the state line. */
export const STATE_TEXT_CLASS: Record<ChannelState, string> = {
  unknown: "text-zinc-500",
  closing: "text-amber-300",
  closed: "text-sky-300",
  opening: "text-amber-300",
  open: "text-green-300",
  comfort: "text-lime-300",
  partially_open: "text-orange-300",
  obstruction: "text-red-400",
  in_motion: "text-amber-300",
};

export function isMoving(ch: Channel): boolean {
  return ch.state === "opening" || ch.state === "closing" || ch.state === "in_motion";
}

export function needsAttention(ch: Channel): boolean {
  return ch.state === "obstruction" || ch.state_type === "timed_out";
}

/** A channel that expects motor feedback but has never heard from the motor. */
export function isUnpaired(ch: Channel): boolean {
  return ch.proto === "2way" && ch.bidirectional_feedback && !ch.last_seen_ts;
}

export function isLightOrSwitch(ch: Channel): boolean {
  return ch.device_class === "light" || ch.device_class === "switch";
}

/** Opening in percent (100 = fully open), or null when unknown. */
export function openPercent(ch: Channel): number | null {
  if (ch.state === "open") return 100;
  if (ch.state === "closed") return 0;
  if (ch.state === "partially_open" && ch.position !== null && ch.position !== undefined)
    return ch.position;
  return null;
}

export function deviceClassLabel(cls: DeviceClass): string {
  switch (cls) {
    case "generic":
      return m.device_class_generic();
    case "awning":
      return m.device_class_awning();
    case "blind":
      return m.device_class_blind();
    case "curtain":
      return m.device_class_curtain();
    case "damper":
      return m.device_class_damper();
    case "door":
      return m.device_class_door();
    case "garage":
      return m.device_class_garage();
    case "gate":
      return m.device_class_gate();
    case "shade":
      return m.device_class_shade();
    case "shutter":
      return m.device_class_shutter();
    case "window":
      return m.device_class_window();
    case "light":
      return m.device_class_light();
    case "switch":
      return m.device_class_switch();
    case "hidden":
      return m.device_class_hidden();
  }
}

export function deviceClassIcon(cls: DeviceClass): LucideIcon {
  switch (cls) {
    case "awning":
      return Umbrella;
    case "door":
      return DoorClosed;
    case "garage":
      return Warehouse;
    case "gate":
      return Fence;
    case "damper":
      return Wind;
    case "window":
      return AppWindow;
    case "light":
      return Lightbulb;
    case "switch":
      return ToggleRight;
    case "hidden":
      return EyeOff;
    case "generic":
      return Box;
    default:
      return Blinds;
  }
}

export function formatLastSeen(ts: number): string {
  if (!ts) return m.time_never();
  const diff = Math.floor(Date.now() / 1000 - ts);
  if (diff < 5) return m.time_just_now();
  if (diff < 60) return m.time_seconds_ago({ n: diff });
  if (diff < 3600) return m.time_minutes_ago({ n: Math.floor(diff / 60) });
  return m.time_hours_ago({ n: Math.floor(diff / 3600) });
}

export function formatSerial(serial: number): string {
  return "0x" + serial.toString(16).toUpperCase().padStart(8, "0");
}

export type SendCmd = (cmd_name: string, extra_payload?: number) => void;

/** Builds a sender of channel_cmd messages for one channel. */
export function makeSendCmd(onSend: (msg: object) => void, serial: number): SendCmd {
  return (cmd_name, extra_payload) =>
    onSend({
      cmd: "channel_cmd",
      serial,
      cmd_name,
      ...(extra_payload !== undefined && { extra_payload }),
    });
}
