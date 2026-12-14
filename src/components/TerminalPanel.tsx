import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal as Xterm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ChevronDown, RotateCw, Terminal } from "lucide-react";
import "@xterm/xterm/css/xterm.css";
import "../styles/terminal.css";

export type TerminalShell = { name: string; path: string };
type Output = { output: number[]; cursor: number; exited: boolean; truncated: boolean };
type Phase = "starting" | "running" | "exited" | "failed";
const SHELL_PREFERENCE = "omni.terminal.shell";

function shellLabel(shell: TerminalShell): string {
  return shell.name === "命令提示符" ? "cmd.exe" : shell.name;
}

function preferredShell(): string | undefined {
  try { return localStorage.getItem(SHELL_PREFERENCE) || undefined; } catch { return undefined; }
}

export function TerminalGuide({ onOpen }: { onOpen: (shell?: TerminalShell) => void }) {
  const [shells, setShells] = useState<TerminalShell[]>([]);
  const [selected, setSelected] = useState(preferredShell);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    void invoke<TerminalShell[]>("terminal_shells").then((choices) => {
      if (disposed) return;
      setShells(choices);
      setSelected((current) => choices.some((shell) => shell.path === current) ? current : choices[0]?.path);
      setError("");
    }).catch((reason: unknown) => {
      if (!disposed) setError(String(reason));
    });
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const openSelectedShell = () => {
    const shell = shells.find((choice) => choice.path === selected) ?? shells[0];
    onOpen(shell ?? (selected ? { name: selected.split(/[\\/]/).pop() ?? selected, path: selected } : undefined));
  };

  const selectShell = (shell: TerminalShell) => {
    setSelected(shell.path);
    setOpen(false);
    try { localStorage.setItem(SHELL_PREFERENCE, shell.path); } catch {}
    onOpen(shell);
  };

  return (
    <div className="chat-topic-guide__entry terminal-guide" ref={menuRef}>
      <button type="button" className="terminal-guide__launch" aria-label="新建终端 在会话工作区运行命令" onClick={openSelectedShell} />
      <span className="terminal-guide__icon" aria-hidden="true"><Terminal size={22} strokeWidth={1.8} /></span>
      <span className="terminal-guide__text">
        <span className="terminal-guide__title-row">
          <strong>新建终端</strong>
          <button
            type="button"
            className="terminal-guide__trigger"
            aria-label="选择终端 Shell"
            aria-haspopup="menu"
            aria-expanded={open}
            title={error || "选择终端 Shell"}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronDown size={14} strokeWidth={1.8} />
          </button>
        </span>
        <small>在会话工作区运行命令</small>
      </span>
      <span className="terminal-guide__shortcut" aria-hidden="true">Ctrl +</span>
      {open ? (
        <div className="terminal-guide__menu" role="menu" aria-label="选择终端 Shell">
          {shells.length > 0 ? shells.map((shell) => (
            <button
              type="button"
              role="menuitem"
              className={`terminal-guide__option${shell.path === selected ? " is-selected" : ""}`}
              key={shell.path}
              onClick={() => selectShell(shell)}
            >
              <span>{shellLabel(shell)}</span>
              {shell.path === selected ? <span aria-hidden="true">✓</span> : null}
            </button>
          )) : (
            <span className="terminal-guide__empty" role="status">{error || "正在读取可用 Shell…"}</span>
          )}
        </div>
      ) : null}
    </div>
  );
}

export default function TerminalPanel({ cwd, shellPath, active }: { cwd: string; shellPath?: string; active: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Xterm | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [phase, setPhase] = useState<Phase>("starting");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (active) terminalRef.current?.focus();
  }, [active]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const terminalId = `ui-terminal-${crypto.randomUUID()}`;
    const terminal = new Xterm({
      fontFamily: '"Cascadia Mono", "Consolas", monospace',
      fontSize: 13,
      scrollback: 5000,
      cursorBlink: true,
      allowProposedApi: false,
    });
    terminalRef.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    let disposed = false;
    let connected = false;
    let writable = false;
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resizeFrame = 0;
    let inputChain = Promise.resolve();
    let resizeChain = Promise.resolve();
    setPhase("starting");
    setError("");
    const fail = (reason: unknown) => {
      if (disposed) return;
      writable = false;
      setPhase("failed");
      setError(String(reason));
    };
    const theme = () => {
      const style = getComputedStyle(container);
      terminal.options.theme = {
        background: style.getPropertyValue("--omni-panel-bg").trim() || "#171717",
        foreground: style.getPropertyValue("--omni-app-text").trim() || "#eeeeee",
        cursor: style.getPropertyValue("--omni-app-text").trim() || "#eeeeee",
        selectionBackground: "#6478b866",
      };
    };
    theme();
    const themeObserver = new MutationObserver(theme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
    const resize = () => {
      if (disposed || !activeRef.current || !container.clientWidth || !container.clientHeight) return;
      fit.fit();
      if (connected) {
        resizeChain = resizeChain.then(async () => {
          if (!disposed) await invoke("terminal_resize", { input: { terminalId, cols: terminal.cols, rows: terminal.rows } });
        }).catch(fail);
      }
    };
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(resize);
    });
    observer.observe(container);
    resize();
    const input = terminal.onData((data) => {
      if (!writable || disposed) return;
      inputChain = inputChain.then(async () => {
        if (!disposed && writable) await invoke("terminal_write", { input: { terminalId, input: data } });
      }).catch(fail);
    });
    const poll = async () => {
      try {
        const result = await invoke<Output>("terminal_output", { input: { terminalId, cursor } });
        if (disposed) return;
        if (result.truncated) terminal.reset();
        if (result.output.length) {
          await new Promise<void>((resolve) => terminal.write(new Uint8Array(result.output), resolve));
        }
        if (disposed) return;
        cursor = result.cursor;
        if (result.exited) {
          writable = false;
          setPhase("exited");
          return;
        }
        timer = setTimeout(() => { void poll(); }, result.output.length >= 65536 ? 0 : activeRef.current ? 80 : 300);
      } catch (reason) { fail(reason); }
    };
    const creation = (async () => {
      const choices = await invoke<TerminalShell[]>("terminal_shells");
      if (disposed) return false;
      const requested = shellPath ?? preferredShell();
      const selected = choices.find((shell) => shell.path === requested)?.path;
      await invoke("terminal_create", { input: { terminalId, cwd, shellPath: selected, cols: terminal.cols, rows: terminal.rows } });
      connected = true;
      if (disposed) return true;
      writable = true;
      setPhase("running");
      resize();
      if (activeRef.current) terminal.focus();
      void poll();
      return true;
    })();
    void creation.catch(fail);
    return () => {
      disposed = true;
      writable = false;
      clearTimeout(timer);
      cancelAnimationFrame(resizeFrame);
      observer.disconnect();
      themeObserver.disconnect();
      input.dispose();
      terminal.dispose();
      if (terminalRef.current === terminal) terminalRef.current = null;
      void creation.then(async (created) => {
        if (created) await invoke("terminal_close", { input: { terminalId } });
      }).catch(() => undefined);
    };
  }, [cwd, shellPath, attempt]);

  return (
    <section className="terminal-panel" aria-label="终端">
      <div className="terminal-panel__screen" ref={containerRef} />
      {phase !== "running" ? <div className="terminal-panel__status" role={phase === "failed" ? "alert" : "status"}>
        <span>{phase === "starting" ? "正在启动终端…" : phase === "exited" ? "终端已退出" : error}</span>
        {phase !== "starting" ? <button type="button" onClick={() => setAttempt((value) => value + 1)}><RotateCw size={13} />重新启动</button> : null}
      </div> : null}
    </section>
  );
}
