"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { maxSettingLength, settingsGroups, type SettingsSnapshot } from "./fields";

const fieldClass = "resource-field min-h-11 w-full rounded-xl border px-3 py-2 text-base font-normal";
const primaryClass = "min-h-11 rounded-lg bg-teal-700 px-6 py-2.5 font-medium text-white hover:bg-teal-800 disabled:opacity-60";

async function requestSettings(update?: { revision: string; changes: Record<string, string> }, signal?: AbortSignal) {
  const response = await fetch("/api/settings", {
    method: update ? "PATCH" : "GET",
    cache: "no-store",
    headers: update ? { "Content-Type": "application/json" } : undefined,
    body: update && JSON.stringify(update),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "配置请求失败。");
  return data as SettingsSnapshot;
}

export default function SettingsPage() {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [changes, setChanges] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const dirty = Object.keys(changes).length > 0;

  useEffect(() => {
    const controller = new AbortController();
    requestSettings(undefined, controller.signal)
      .then((latest) => {
        if (!controller.signal.aborted) setSnapshot(latest);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "无法访问配置服务。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setPending(false);
      });
    return () => controller.abort();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !snapshot || !dirty) return;
    setPending(true);
    setError("");
    setStatus("");
    try {
      setSnapshot(await requestSettings({ revision: snapshot.revision, changes }));
      setChanges({});
      setStatus("配置已保存到 .env。请重启应用使更改生效。");
    } catch (error) {
      setError(error instanceof Error && error.message ? error.message : "无法访问配置服务。");
    } finally {
      setPending(false);
    }
  }

  function change(key: string, value: string, original?: string) {
    setStatus("");
    setChanges((previous) => {
      const updated = { ...previous };
      if (value === original) delete updated[key];
      else updated[key] = value;
      return updated;
    });
  }

  async function reload() {
    if (dirty && !window.confirm("放弃未保存的修改并重新读取？")) return;
    setPending(true);
    setError("");
    setStatus("");
    try {
      setSnapshot(await requestSettings());
      setChanges({});
      setStatus("已重新读取 .env。");
    } catch (error) {
      setError(error instanceof Error ? error.message : "无法访问配置服务。");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-8 sm:px-10 sm:py-14">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">应用配置</h1>
        <Link href="/" className="queue-trigger">返回资源录入</Link>
      </header>
      <p className="mt-3 text-sm text-(--muted)">
        编辑项目的 <code>.env</code> 文件，保存后重启应用生效。系统环境变量和优先级更高的 <code>.env.*</code> 文件仍可覆盖这里的值。
      </p>
      <form className="mt-6 grid gap-5" onSubmit={submit}>
        {!snapshot && (pending ? (
          <p role="status" className="text-sm text-(--muted)">正在读取配置…</p>
        ) : (
          <button className="resource-reset justify-self-start" type="button" onClick={reload}>重试读取</button>
        ))}
        {snapshot && (
          <>
            {settingsGroups.map(({ title, fields }, index) => (
              <section key={title} aria-labelledby={`settings-group-${index}`} className="resource-form">
                <h2 id={`settings-group-${index}`} className="mb-4 text-xl font-semibold">{title}</h2>
                <fieldset aria-labelledby={`settings-group-${index}`} disabled={pending}
                  className="grid min-w-0 gap-4 disabled:opacity-70 sm:grid-cols-2">
                  {fields.map(({ key, label, kind, hint }) => {
                    const original = snapshot.values[key] ?? "";
                    const value = changes[key] ?? original;
                    const description = hint ? `${key}-hint` : undefined;
                    return (
                      <div key={key} className="grid min-w-0 content-start gap-1.5 text-sm">
                        <label htmlFor={key} className="font-medium">{label}</label>
                        <code className="break-all text-xs text-(--muted)">{key}</code>
                        {kind === "boolean" ? (
                          <select id={key} className={fieldClass} value={value === "true" ? "true" : "false"}
                            aria-describedby={description} onChange={(event) => change(key, event.target.value, original)}>
                            <option value="false">关闭</option>
                            <option value="true">开启</option>
                          </select>
                        ) : (
                          <div className="relative">
                            <input id={key} className={fieldClass} type="text"
                              autoComplete="off" spellCheck={false} maxLength={maxSettingLength}
                              aria-describedby={description} value={value}
                              onChange={(event) => change(key, event.target.value, original)} />
                            <button type="button" className="resource-clear" aria-label={`清除${title}的${label}`} disabled={!value}
                              onClick={(event) => {
                                event.currentTarget.ownerDocument.getElementById(key)?.focus();
                                change(key, "", original);
                              }}>
                              <span aria-hidden="true">×</span>
                            </button>
                          </div>
                        )}
                        {hint && <p id={description} className="text-xs text-(--muted)">{hint}</p>}
                      </div>
                    );
                  })}
                </fieldset>
              </section>
            ))}
            <div className="flex flex-wrap gap-3">
              <button className={primaryClass} type="submit" disabled={pending || !dirty}>{pending ? "保存中…" : "保存配置"}</button>
              <button className="resource-reset" type="button" disabled={pending} onClick={reload}>重新读取</button>
              <button className="resource-reset" type="button" disabled={pending || !dirty} onClick={() => {
                if (dirty && !window.confirm("放弃未保存的修改？")) return;
                setChanges({});
                setError("");
              }}>放弃修改</button>
            </div>
          </>
        )}
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
        {status && <p role="status" className="text-sm text-(--accent)">{status}</p>}
      </form>
    </main>
  );
}
