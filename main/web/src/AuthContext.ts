import { createContext } from "preact";

export type ControlView = "advanced" | "simple";

export interface AuthCtx {
  password: string | null;
  language: string;
  /** Control tab layout (gateway setting, from /api/info). */
  controlView: ControlView;
  setControlView: (v: ControlView) => void;
  hostname: string;
  chip: string;
  version: string;
  onLogout: () => void;
}

export const AuthContext = createContext<AuthCtx>({
  password: null,
  language: "en",
  controlView: "advanced",
  setControlView: () => {},
  hostname: "",
  chip: "",
  version: "",
  onLogout: () => {},
});
