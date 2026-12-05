import { useEffect, useRef, useState } from "preact/hooks";
import { ComponentChildren } from "preact";
import {
  Check,
  CircleCheckBig,
  Info,
  KeyRound,
  LoaderCircle,
  RadioTower,
  TriangleAlert,
  Unlink,
  Wand2,
} from "lucide-preact";
import { ParaglideMessage } from "@inlang/paraglide-js-react";
import { Modal } from "./ui/Modal";
import { Button } from "./ui/Button";
import { Collapsible } from "./ui/Collapsible";
import { MotionButtons } from "./MotionButtons";
import { ControlView } from "./AuthContext";
import { Channel, DEVICE_CLASS_OPTIONS, DeviceClass, toMqttName } from "./channelTypes";
import { deviceClassLabel, isLightOrSwitch, makeSendCmd } from "./channelUi";
import { m } from "./paraglide/messages.js";

type Method = "remote" | "master" | "unpair" | "progmode";
type Step = "details" | "method" | "steps" | "test" | "unpaired";

interface ChannelWizardProps {
  /** "add": create a channel and pair it; "program": pair/unpair an existing one. */
  mode: "add" | "program";
  view: ControlView;
  /** Channel to program (mode "program"). */
  channel?: Channel;
  /** Live channel list: used to find the newly created channel and follow its state. */
  channels: Channel[];
  onSend: (msg: object) => void;
  onDelete: (ch: Channel) => void;
  onClose: () => void;
}

const inputCls =
  "w-full bg-zinc-800 text-zinc-100 border border-zinc-600 focus:border-blue-500 outline-none rounded-lg px-3 py-2.5 text-[15px]";

/* ── Small building blocks ───────────────────────────────────────────────── */

function ChoiceCard({
  selected,
  onClick,
  icon,
  title,
  desc,
  testId,
}: {
  selected: boolean;
  onClick: () => void;
  icon?: ComponentChildren;
  title: string;
  desc: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      class={`w-full text-left flex gap-3 rounded-xl border p-3 cursor-pointer transition-colors ${
        selected
          ? "border-blue-500 bg-blue-950/40"
          : "border-zinc-700 bg-zinc-900 hover:border-zinc-500"
      }`}
    >
      {icon && (
        <span
          class={`mt-0.5 w-9 h-9 shrink-0 rounded-lg flex items-center justify-center ${
            selected ? "bg-blue-600 text-white" : "bg-zinc-800 text-zinc-400"
          }`}
        >
          {icon}
        </span>
      )}
      <span class="flex-1 min-w-0">
        <span class="block font-medium text-[15px] text-zinc-100">{title}</span>
        <span class="block text-[13px] text-zinc-400 leading-snug mt-0.5">{desc}</span>
      </span>
    </button>
  );
}

function Progress({ steps, current }: { steps: string[]; current: number }) {
  return (
    <ol class="flex items-center gap-2 mb-4 text-xs">
      {steps.map((s, i) => (
        <li key={s} class="flex items-center gap-2 flex-1 min-w-0">
          <span
            class={`w-6 h-6 shrink-0 rounded-full flex items-center justify-center font-semibold ${
              i < current
                ? "bg-blue-600 text-white"
                : i === current
                  ? "bg-blue-600/20 text-blue-300 ring-1 ring-blue-500"
                  : "bg-zinc-800 text-zinc-500"
            }`}
          >
            {i < current ? <Check size={13} /> : i + 1}
          </span>
          <span class={`truncate ${i === current ? "text-zinc-100" : "text-zinc-500"}`}>{s}</span>
          {i < steps.length - 1 && <span class="flex-1 h-px bg-zinc-800 min-w-2" />}
        </li>
      ))}
    </ol>
  );
}

/** One instruction in the pairing checklist. */
function StepItem({
  n,
  state,
  text,
  children,
}: {
  n: number;
  state: "done" | "active" | "todo";
  text: string;
  children?: ComponentChildren;
}) {
  return (
    <li class={`flex gap-3 ${state === "todo" ? "opacity-40" : ""}`}>
      <span
        class={`w-7 h-7 shrink-0 rounded-full flex items-center justify-center text-sm font-semibold ${
          state === "done"
            ? "bg-green-600 text-white"
            : state === "active"
              ? "bg-blue-600 text-white"
              : "bg-zinc-800 text-zinc-400"
        }`}
      >
        {state === "done" ? <Check size={15} /> : n}
      </span>
      <div class="flex-1 min-w-0 pt-0.5">
        <p class="text-[15px] text-zinc-200 leading-snug">{text}</p>
        {state === "active" && children && <div class="mt-3 flex flex-wrap gap-2">{children}</div>}
      </div>
    </li>
  );
}

/* ── Pairing procedures ──────────────────────────────────────────────────── */

interface ProcStep {
  text: string;
  /** Button that sends a command; without it the step is confirmed manually. */
  action?: { label: string; cmd: string };
  confirm?: string;
}

function procedure(method: Method): ProcStep[] {
  switch (method) {
    case "remote":
      return [
        { text: m.wiz_remote_step1(), confirm: m.wiz_remote_step1_check() },
        { text: m.wiz_remote_step2(), action: { label: m.wiz_pair_button(), cmd: "STOP_UP" } },
        { text: m.wiz_remote_step3() },
      ];
    case "unpair":
      return [
        { text: m.wiz_remote_step1(), confirm: m.wiz_remote_step1_check() },
        { text: m.wiz_unpair_step2(), action: { label: m.wiz_unpair_button(), cmd: "STOP_UP" } },
      ];
    case "master":
      return [
        { text: m.wiz_master_step1(), confirm: m.wiz_master_step1_check() },
        { text: m.wiz_master_step2(), action: { label: m.wiz_pair_master_button(), cmd: "PROG" } },
        { text: m.wiz_master_step3(), action: { label: m.wiz_finish_prog_button(), cmd: "PROG" } },
      ];
    case "progmode":
      return [
        { text: m.wiz_progmode_step(), action: { label: m.wiz_progmode_button(), cmd: "PROG" } },
      ];
  }
}

/* ── Wizard ──────────────────────────────────────────────────────────────── */

export function ChannelWizard({
  mode,
  view,
  channel,
  channels,
  onSend,
  onDelete,
  onClose,
}: ChannelWizardProps) {
  const advanced = view === "advanced";
  const [step, setStep] = useState<Step>(mode === "add" ? "details" : "method");
  const [serial, setSerial] = useState<number | null>(channel?.serial ?? null);

  // Details (add mode)
  const [name, setName] = useState("");
  const [proto, setProto] = useState<"1way" | "2way">("2way");
  const [deviceClass, setDeviceClass] = useState<DeviceClass>("shutter");
  const [mqttName, setMqttName] = useState("");
  const [creating, setCreating] = useState(false);
  const knownSerials = useRef<Set<number>>(new Set());

  // Pairing
  const [method, setMethod] = useState<Method>("remote");
  const [procIdx, setProcIdx] = useState(0);
  const [sent, setSent] = useState(false);

  // Test
  const [testStart, setTestStart] = useState<number | null>(null);

  const ch = serial !== null ? channels.find((c) => c.serial === serial) : undefined;

  // After create_channel, pick up the new channel when the gateway broadcasts it.
  useEffect(() => {
    if (!creating) return;
    const created = channels.find(
      (c) => !knownSerials.current.has(c.serial) && c.name === name.trim(),
    );
    if (created) {
      setSerial(created.serial);
      setCreating(false);
      setStep("method");
    }
  }, [channels, creating, name]);

  const create = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    knownSerials.current = new Set(channels.map((c) => c.serial));
    setCreating(true);
    onSend({
      cmd: "create_channel",
      name: trimmed,
      proto,
      device_class: deviceClass,
      mqtt_name: mqttName.trim() || toMqttName(trimmed),
    });
  };

  const startMethod = (mt: Method) => {
    setMethod(mt);
    setProcIdx(0);
    setSent(false);
    setStep("steps");
  };

  const steps = procedure(method);
  const send = (cmd: string) => {
    if (!ch) return;
    makeSendCmd(onSend, ch.serial)(cmd);
    setSent(true);
  };
  const nextProc = () => {
    setSent(false);
    if (procIdx + 1 < steps.length) {
      setProcIdx(procIdx + 1);
    } else if (method === "unpair") {
      setStep("unpaired");
    } else if (method === "progmode") {
      onClose();
    } else {
      setTestStart(null);
      setStep("test");
    }
  };

  /* ── Titles and progress ── */
  const title =
    mode === "add"
      ? m.wiz_add_title()
      : m.wiz_program_title({ name: ch?.name ?? channel?.name ?? "" });
  const progressSteps = [m.wiz_step_details(), m.wiz_step_pair(), m.wiz_step_test()];
  const progressIdx = step === "details" ? 0 : step === "test" ? 2 : 1;

  /* ── Footer ── */
  let footer: ComponentChildren;
  if (step === "details") {
    footer = (
      <>
        <Button size="lg" onClick={onClose}>
          {m.cancel()}
        </Button>
        <Button
          size="lg"
          variant="primary"
          onClick={create}
          disabled={!name.trim() || creating}
          class="flex items-center gap-2"
        >
          {creating && <LoaderCircle size={15} class="animate-spin" />}
          {creating ? m.wiz_creating() : m.wiz_next()}
        </Button>
      </>
    );
  } else if (step === "steps") {
    footer = (
      <Button size="lg" onClick={() => setStep("method")}>
        {m.wiz_back()}
      </Button>
    );
  } else if (step === "test") {
    footer = (
      <Button size="lg" variant="primary" onClick={onClose}>
        {m.wiz_finish()}
      </Button>
    );
  } else if (step === "unpaired") {
    footer = (
      <>
        {ch && (
          <Button
            size="lg"
            variant="danger"
            onClick={() => {
              onClose();
              onDelete(ch);
            }}
          >
            {m.wiz_delete_channel()}
          </Button>
        )}
        <Button size="lg" variant="primary" onClick={onClose}>
          {m.wiz_finish()}
        </Button>
      </>
    );
  } else {
    footer = (
      <Button size="lg" onClick={onClose}>
        {m.cancel()}
      </Button>
    );
  }

  return (
    <Modal title={title} onCancel={onClose} size="lg" footer={footer}>
      {mode === "add" && <Progress steps={progressSteps} current={progressIdx} />}

      {/* ── Step: details ── */}
      {step === "details" && (
        <div class="flex flex-col gap-4">
          <div>
            <label class="block text-sm text-zinc-300 mb-1.5" for="wiz-name">
              {m.form_channel_name_label()}
            </label>
            <input
              id="wiz-name"
              type="text"
              autoFocus
              placeholder={m.form_channel_name_placeholder()}
              value={name}
              maxLength={32}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === "Enter" && create()}
              class={inputCls}
            />
            {!advanced && (
              <p class="text-[13px] text-zinc-500 mt-1.5">{m.simple_add_name_hint()}</p>
            )}
          </div>

          {advanced && (
            <>
              <div>
                <span class="block text-sm text-zinc-300 mb-1.5">{m.form_protocol_label()}</span>
                <div class="flex flex-col gap-2">
                  <ChoiceCard
                    selected={proto === "2way"}
                    onClick={() => setProto("2way")}
                    title={m.wiz_type_2way_title()}
                    desc={m.wiz_type_2way_desc()}
                  />
                  <ChoiceCard
                    selected={proto === "1way"}
                    onClick={() => setProto("1way")}
                    title={m.wiz_type_1way_title()}
                    desc={m.wiz_type_1way_desc()}
                  />
                </div>
              </div>

              <div>
                <label class="block text-sm text-zinc-300 mb-1.5" for="wiz-class">
                  {m.form_device_class_label()}
                </label>
                <select
                  id="wiz-class"
                  value={deviceClass}
                  onChange={(e) =>
                    setDeviceClass((e.target as HTMLSelectElement).value as DeviceClass)
                  }
                  class={inputCls}
                >
                  {DEVICE_CLASS_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {deviceClassLabel(o.value)}
                    </option>
                  ))}
                </select>
                <p class="text-[13px] text-zinc-500 mt-1.5 leading-snug">
                  {m.form_device_class_hint()}
                </p>
              </div>

              <Collapsible label={m.wiz_more_options()}>
                <label class="block text-sm text-zinc-300 mb-1.5" for="wiz-mqtt">
                  {m.form_mqtt_name_label()}
                </label>
                <input
                  id="wiz-mqtt"
                  type="text"
                  placeholder={toMqttName(name) || "mqtt_name"}
                  value={mqttName}
                  maxLength={63}
                  onInput={(e) => setMqttName((e.target as HTMLInputElement).value)}
                  class={`${inputCls} font-mono`}
                />
              </Collapsible>
            </>
          )}
        </div>
      )}

      {/* ── Step: method ── */}
      {step === "method" && (
        <div class="flex flex-col gap-2">
          <p class="text-[15px] text-zinc-200 mb-1">{m.wiz_method_title()}</p>
          <ChoiceCard
            testId="method-remote"
            selected={false}
            onClick={() => startMethod("remote")}
            icon={<RadioTower size={18} />}
            title={m.wiz_method_remote_title()}
            desc={m.wiz_method_remote_desc()}
          />
          <ChoiceCard
            testId="method-master"
            selected={false}
            onClick={() => startMethod("master")}
            icon={<KeyRound size={18} />}
            title={m.wiz_method_master_title()}
            desc={m.wiz_method_master_desc()}
          />
          {mode === "program" && (
            <>
              <ChoiceCard
                selected={false}
                onClick={() => startMethod("unpair")}
                icon={<Unlink size={18} />}
                title={m.wiz_method_unpair_title()}
                desc={m.wiz_method_unpair_desc()}
              />
              {advanced && (
                <ChoiceCard
                  selected={false}
                  onClick={() => startMethod("progmode")}
                  icon={<Wand2 size={18} />}
                  title={m.wiz_method_progmode_title()}
                  desc={m.wiz_method_progmode_desc()}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* ── Step: pairing instructions ── */}
      {step === "steps" && (
        <div>
          {method === "master" && (
            <div class="flex gap-2 rounded-lg border border-amber-800 bg-amber-950/60 text-amber-200 text-[13px] p-3 mb-4">
              <TriangleAlert size={16} class="shrink-0 mt-0.5" />
              <span>{m.wiz_master_warning()}</span>
            </div>
          )}
          <ol class="flex flex-col gap-5">
            {steps.map((s, i) => (
              <StepItem
                key={i}
                n={i + 1}
                state={i < procIdx ? "done" : i === procIdx ? "active" : "todo"}
                text={s.text}
              >
                {s.action ? (
                  sent ? (
                    <div class="w-full">
                      <p class="text-[13px] text-zinc-400 mb-2">{m.wiz_sent()}</p>
                      <div class="flex flex-wrap gap-2">
                        <Button size="md" variant="primary" onClick={nextProc}>
                          {m.wiz_yes_next()}
                        </Button>
                        <Button size="md" onClick={() => send(s.action!.cmd)}>
                          {m.wiz_retry()}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button size="md" variant="primary" onClick={() => send(s.action!.cmd)}>
                      {s.action.label}
                    </Button>
                  )
                ) : (
                  <Button
                    size="md"
                    variant={s.confirm ? "primary" : "secondary"}
                    onClick={nextProc}
                  >
                    {s.confirm ? (
                      <span class="flex items-center gap-1.5">
                        <Check size={15} /> {s.confirm}
                      </span>
                    ) : (
                      m.wiz_next()
                    )}
                  </Button>
                )}
              </StepItem>
            ))}
          </ol>
          <p class="text-[13px] text-zinc-500 mt-5 flex items-center gap-1.5">
            <Info size={13} class="shrink-0" />
            <ParaglideMessage
              message={m.wiz_manuals}
              inputs={{}}
              markup={{
                a: ({ children }) => (
                  <a
                    href="https://mobilus.pl/pobierz-2-2/"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="underline hover:text-zinc-300"
                  >
                    {children}
                  </a>
                ),
              }}
            />
          </p>
        </div>
      )}

      {/* ── Step: test ── */}
      {step === "test" && ch && (
        <div class="flex flex-col items-center text-center gap-4 py-2">
          <div>
            <p class="text-base font-medium text-zinc-100">{m.wiz_test_title()}</p>
            <p class="text-[13px] text-zinc-400 mt-1">{m.wiz_test_desc()}</p>
          </div>
          <MotionButtons
            large
            lightSwitch={isLightOrSwitch(ch)}
            sendCmd={(cmd, extra) => {
              if (testStart === null) setTestStart(Math.floor(Date.now() / 1000) - 1);
              makeSendCmd(onSend, ch.serial)(cmd, extra);
            }}
          />
          {ch.proto === "2way" && ch.bidirectional_feedback ? (
            testStart !== null &&
            (ch.last_seen_ts >= testStart ? (
              <p class="flex items-center gap-2 text-green-300 text-[15px]">
                <CircleCheckBig size={18} /> {m.wiz_test_ok({ rssi: ch.rssi })}
              </p>
            ) : (
              <p class="flex items-center gap-2 text-zinc-400 text-[15px]">
                <LoaderCircle size={16} class="animate-spin" /> {m.wiz_test_waiting()}
              </p>
            ))
          ) : (
            <p class="text-[13px] text-zinc-400">{m.wiz_test_1way()}</p>
          )}
        </div>
      )}

      {/* ── Step: unpaired ── */}
      {step === "unpaired" && (
        <p class="flex items-start gap-2 text-[15px] text-zinc-200">
          <CircleCheckBig size={18} class="text-green-400 shrink-0 mt-0.5" />
          {m.wiz_unpair_done()}
        </p>
      )}
    </Modal>
  );
}
