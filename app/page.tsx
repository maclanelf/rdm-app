"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import DownloadDrawer from "./views/downloads/drawer";
import { formatBytes } from "./views/downloads/format-bytes";
import { panTypes, parseResourceLink, resourceFieldLimits, sanitizeResourceTitle, withShareAccessCode } from "./api/resources/resource-input";

const fieldClass = "resource-field min-h-11 w-full rounded-xl border px-3 py-2 text-base font-normal";

function DownloadSpace() {
  const [space, setSpace] = useState<{ drive: string | null; freeBytes: number | null }>();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        const response = await fetch("/api/download-space", { signal: controller.signal });
        const data = await response.json();
        if (!controller.signal.aborted) setSpace({ drive: data.drive, freeBytes: response.ok ? data.freeBytes : null });
      } catch {
        if (!controller.signal.aborted) setSpace({ drive: null, freeBytes: null });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 30_000);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  return (
    <p className="text-sm text-(--muted)">
      下载目录{space?.drive ? `（${space.drive}）` : ""}剩余空间：{" "}
      <span className="font-medium tabular-nums">
        {space === undefined ? "查询中…" : space.freeBytes === null ? "暂不可用" : formatBytes(space.freeBytes)}
      </span>
    </p>
  );
}

function ClearableField({ name, label, required, value, onClear, children, hint }: {
  name: string;
  label: string;
  required?: boolean;
  value: string;
  onClear: () => void;
  children: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-2 text-sm font-medium">
      <label htmlFor={name}>{label}{required && "（必填）"}</label>
      <div className="relative">
        {children}
        <button id={`${name}-clear`} type="button" className="resource-clear" aria-label={`清除${label}`} disabled={!value}
          onClick={(event) => {
            event.currentTarget.ownerDocument.getElementById(name)?.focus();
            onClear();
          }}>
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {hint}
    </div>
  );
}

function PanTypeField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const activeOption = open && activeIndex >= 0 ? `pan-type-option-${activeIndex}` : undefined;

  function close() {
    setOpen(false);
    setActiveIndex(-1);
  }

  function choose(type: string) {
    onChange(type);
    close();
  }

  return (
    <ClearableField name="panType" label="盘类型" required value={value} onClear={() => choose("")}>
      <input ref={inputRef} id="panType" name="panType" required value={value} maxLength={resourceFieldLimits.panType}
        placeholder="选择或填写盘类型" autoComplete="off" className={`${fieldClass} pe-20!`}
        role="combobox" aria-expanded={open} aria-controls="pan-type-options" aria-autocomplete="none"
        aria-activedescendant={activeOption}
        onClick={() => setOpen(true)} onBlur={close}
        onChange={(event) => {
          onChange(event.target.value);
          setActiveIndex(-1);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const direction = event.key === "ArrowDown" ? 1 : -1;
            const current = activeIndex === -1 ? panTypes.findIndex((type) => type === value) : activeIndex;
            const next = current === -1 && direction === -1 ? panTypes.length - 1 : current + direction;
            setOpen(true);
            setActiveIndex(Math.max(0, Math.min(panTypes.length - 1, next)));
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            close();
          } else if (event.key === "Enter" && open) {
            event.preventDefault();
            if (activeIndex >= 0) choose(panTypes[activeIndex]);
            else close();
          }
        }} />
      <button type="button" tabIndex={-1} aria-label={open ? "收起盘类型选项" : "展开盘类型选项"}
        aria-expanded={open} aria-controls="pan-type-options"
        className="absolute end-10 top-1 grid size-9 place-items-center rounded-lg text-(--muted) hover:enabled:bg-(--accent-soft)"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          inputRef.current?.focus();
          if (open) close();
          else setOpen(true);
        }}>
        <span aria-hidden="true" className="-mt-1 size-2 rotate-45 border-e-[1.5px] border-b-[1.5px]" />
      </button>
      <ul id="pan-type-options" role="listbox" aria-label="盘类型选项" hidden={!open}
        className="absolute inset-x-0 top-full z-20 mt-1 max-h-60 overflow-y-auto overscroll-contain rounded-xl border border-(--line) bg-(--surface) p-1 shadow-lg">
        {panTypes.map((type, index) => (
          <li key={type} id={`pan-type-option-${index}`} role="option" aria-selected={type === value}
            ref={open && activeIndex === index ? (option) => option?.scrollIntoView({ block: "nearest" }) : undefined}
            className={`flex min-h-9 cursor-pointer items-center justify-between rounded-lg px-3 hover:bg-(--accent-soft) ${activeIndex === index ? "bg-(--accent-soft)" : ""}`}
            onMouseDown={(event) => event.preventDefault()} onClick={() => choose(type)}>
            {type}
            {type === value && <span aria-hidden="true" className="text-(--accent)">✓</span>}
          </li>
        ))}
      </ul>
    </ClearableField>
  );
}

const emptyDetails = {
  unzipPassword1: "",
  unzipPassword2: "",
  unzipPassword3: "",
  originLink: "",
  AIUnzipRemark: "",
  remark: "",
};

/** 资源录入页：解析用户粘贴的分享信息，并把表单字段提交给资源接口。 */
export default function Home() {
  const duplicateDialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [panlink, setPanlink] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [panType, setPanType] = useState("");
  const [details, setDetails] = useState(emptyDetails);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [savedAlias, setSavedAlias] = useState("");
  const [duplicates, setDuplicates] = useState<{ title?: string; link?: string }>({});
  // 记录上次解析出的链接，仅用于判断是否需要重新自动填充，无需触发渲染。
  const parsedLink = useRef("");

  function updatePanlink(value: string) {
    setPanlink(value);
    setPanType((current) => current === "BT" ? current : parseResourceLink(value)?.panType ?? "");
    if (parsedLink.current) {
      parsedLink.current = "";
      setAccessCode("");
    }
  }

  function resetFields() {
    setTitle("");
    setPanlink("");
    setPanType("");
    setAccessCode("");
    parsedLink.current = "";
    setDetails(emptyDetails);
  }

  function detailField(name: keyof typeof emptyDetails) {
    return {
      id: name,
      name,
      value: details[name],
      maxLength: resourceFieldLimits[name],
      className: fieldClass,
    };
  }

  function updateDetail(name: keyof typeof emptyDetails, value: string) {
    setDetails((current) => ({ ...current, [name]: value }));
  }

  /** 解析成功时回填规范化链接，返回值供粘贴事件决定是否接管默认行为。 */
  function applyLink(value: string) {
    const link = parseResourceLink(value);
    if (!link) return false;

    setPanlink(link.panlink);
    // 同一条已规范化的链接再次失焦时，保留用户手动修改的盘类型或验证码。
    if (link.panlink !== parsedLink.current || value !== link.panlink) {
      setPanType((current) => current === "BT" ? current : link.panType);
      if (link.accessCode || parsedLink.current) setAccessCode(link.accessCode);
    }
    parsedLink.current = link.panlink;
    return true;
  }

  async function save(fields: FormData, isBT: boolean, allowDuplicate = false) {
    if (allowDuplicate) fields.set("allowDuplicate", "true");
    setSending(true);
    setError("");
    setSavedAlias("");
    try {
      const response = await fetch("/api/resources", {
        method: "POST",
        headers: isBT ? undefined : { "Content-Type": "application/json" },
        body: isBT ? fields : JSON.stringify(Object.fromEntries(fields)),
      });
      const result = await response.json();
      if (response.status === 409 && result.duplicates) {
        setDuplicates({
          title: result.duplicates.title ? sanitizeResourceTitle(String(fields.get("title") ?? "")) : undefined,
          link: result.duplicates.link ? String(fields.get("panlink") ?? "").trim() : undefined,
        });
        duplicateDialog.current?.showModal();
        return;
      }
      if (!response.ok) {
        setError(result.error ?? "无法保存资源，请稍后重试。");
        return;
      }
      setSavedAlias(result.alias);
    } catch {
      setError("无法保存资源，请稍后重试。");
    } finally {
      setSending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    // 先收集字段再进入提交状态，否则禁用后的字段集不会被 FormData 收录。
    const fields = new FormData(form);
    const link = parseResourceLink(panlink);
    if (link) {
      fields.set("panType", panType.trim() || link.panType);
      if (link.panType === "百度" || link.panType === "夸克") {
        const code = accessCode.trim() || link.accessCode;
        fields.set("panlink", withShareAccessCode(link.panlink, code));
        fields.set("accessCode", code);
      }
    }
    const isBT = panType.trim() === "BT";
    await save(fields, isBT);
  }

  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-8 sm:px-10 sm:py-14">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">添加资源</h1>
        <div className="flex flex-wrap items-center gap-3">
          <DownloadSpace />
          <Link href="/settings" className="queue-trigger">配置</Link>
        </div>
      </header>

      <form onSubmit={submit} className="resource-form mt-6">
        <fieldset disabled={sending} className="grid min-w-0 gap-5 disabled:opacity-70">
          {/* 输入时保留编辑中的内容，失焦或粘贴时再按 Windows 目录名规则清理。 */}
          <ClearableField name="title" label="标题" required value={title} onClear={() => setTitle("")}
            hint={<span id="title-hint" className="font-normal opacity-70">自动清理 Windows 目录名中的非法字符，标题过长时会截短。</span>}>
            <input id="title" name="title" required value={title} maxLength={160} className={fieldClass}
              aria-describedby="title-hint" placeholder="粘贴资源标题"
              onChange={(event) => setTitle(event.target.value)}
              onBlur={(event) => setTitle(sanitizeResourceTitle(event.target.value))}
              onPaste={(event) => {
                const { selectionStart, selectionEnd, value } = event.currentTarget;
                const text = event.clipboardData.getData("text/plain");
                event.preventDefault();
                // 按当前选区替换文本，然后对拼接后的完整标题做清理与截断。
                setTitle(sanitizeResourceTitle(value.slice(0, selectionStart ?? value.length) + text + value.slice(selectionEnd ?? value.length)));
              }} />
          </ClearableField>

          <ClearableField name="panlink" label="链接" required={panType.trim() !== "BT"} value={panlink} onClear={() => {
            if (panType.trim() === "BT") {
              setPanlink("");
              parsedLink.current = "";
            } else {
              updatePanlink("");
              setAccessCode("");
            }
          }}
            hint={<span id="link-hint" className="font-normal opacity-70">支持从链接参数或分享文案中提取验证码，并按域名识别盘类型。</span>}>
            <input id="panlink" name="panlink" required={panType.trim() !== "BT"} value={panlink} maxLength={resourceFieldLimits.panlink} className={fieldClass}
              aria-describedby="link-hint" placeholder="粘贴网盘分享链接或磁力链接"
              onChange={(event) => updatePanlink(event.target.value)}
              onBlur={(event) => {
                if (event.relatedTarget?.id !== "panlink-clear") applyLink(event.target.value);
              }}
              onPaste={(event) => {
                const text = event.clipboardData.getData("text/plain");
                // 只有在长度合规且识别成功时接管粘贴，其他情况交给原生输入框处理。
                if (text.length <= resourceFieldLimits.panlink && applyLink(text)) event.preventDefault();
              }} />
          </ClearableField>

          {/* 自动识别的值仍可手动修正，盘类型候选列表也允许输入自定义值。 */}
          <div className="grid gap-5 sm:grid-cols-2">
            <ClearableField name="accessCode" label="验证码" value={accessCode} onClear={() => setAccessCode("")}
              hint={panType === "百度" || panType === "夸克" ? "链接未带提取码时，可在此填写；提交时会自动补到链接。" : undefined}>
              <input id="accessCode" name="accessCode" value={accessCode} maxLength={resourceFieldLimits.accessCode} className={fieldClass}
                autoComplete="off" onChange={(event) => setAccessCode(event.target.value)} />
            </ClearableField>
            <PanTypeField value={panType} onChange={setPanType} />
          </div>
          {panType.trim() === "BT" && (
            <div>
              <label htmlFor="BTFile">BTFile（.torrent）</label>
              <input id="BTFile" name="BTFile" type="file" accept=".torrent" required className={fieldClass} />
            </div>
          )}

          {/* 三个解压密码分别提交，字段名和长度限制与资源接口契约一致。 */}
          <div className="grid gap-5 border-t border-current/15 pt-5 sm:grid-cols-3">
            {([1, 2, 3] as const).map((number) => {
              const name = `unzipPassword${number}` as const;
              return (
                <ClearableField key={name} name={name} label={`解压密码 ${number}`} value={details[name]} onClear={() => updateDetail(name, "")}>
                  <input {...detailField(name)} autoComplete="off" onChange={(event) => updateDetail(name, event.target.value)} />
                </ClearableField>
              );
            })}
          </div>

          <ClearableField name="originLink" label="原网页链接" value={details.originLink} onClear={() => updateDetail("originLink", "")}>
            <input {...detailField("originLink")} type="url" placeholder="https://" onChange={(event) => updateDetail("originLink", event.target.value)} />
          </ClearableField>

          <div className="grid gap-5 sm:grid-cols-2">
            <ClearableField name="AIUnzipRemark" label="AI 解压说明" value={details.AIUnzipRemark} onClear={() => updateDetail("AIUnzipRemark", "")}>
              <textarea {...detailField("AIUnzipRemark")} rows={4} onChange={(event) => updateDetail("AIUnzipRemark", event.target.value)} />
            </ClearableField>
            <ClearableField name="remark" label="备注" value={details.remark} onClear={() => updateDetail("remark", "")}>
              <textarea {...detailField("remark")} rows={4} onChange={(event) => updateDetail("remark", event.target.value)} />
            </ClearableField>
          </div>
        </fieldset>
        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-current/15 pt-5">
          <button type="submit" disabled={sending} className="w-full rounded-lg bg-teal-700 px-6 py-2.5 font-medium text-white hover:bg-teal-800 disabled:opacity-70 sm:w-auto">
            {sending ? "正在保存…" : "保存资源"}
          </button>
          <button type="button" disabled={sending} className="resource-reset w-full sm:w-auto" onClick={() => {
            resetFields();
            setError("");
            setSavedAlias("");
          }}>清除全部</button>
          <DownloadDrawer />
          <p className="w-full text-sm opacity-75">默认状态为未下载，保存后自动生成 MX 别名。</p>
        </div>
        {/* 错误用 alert 及时播报，保存成功用 status 提示新生成的别名。 */}
        {error && <p role="alert" className="mt-4 text-sm text-red-700 dark:text-red-400">{error}</p>}
        {savedAlias && <p role="status" className="mt-4 text-sm text-teal-800 dark:text-teal-300">资源已保存，别名 <strong className="font-mono">{savedAlias}</strong>。</p>}
      </form>
      <dialog ref={duplicateDialog} aria-labelledby="duplicate-title" aria-describedby="duplicate-question" className="duplicate-dialog">
        <div className="duplicate-dialog-content">
          <h2 id="duplicate-title" className="text-lg font-semibold">发现重复资源</h2>
          <ul className="duplicate-dialog-matches" aria-label="重复项" tabIndex={0}>
            {duplicates.title && <li><strong>标题重复</strong><span>{duplicates.title}</span></li>}
            {duplicates.link && <li><strong>链接重复</strong><span>{duplicates.link}</span></li>}
          </ul>
          <p id="duplicate-question" className="text-sm leading-6">可能已经添加过，是否重复添加？</p>
          <div className="duplicate-dialog-actions">
            <button type="button" autoFocus className="resource-reset" onClick={() => duplicateDialog.current?.close()}>取消</button>
            <button type="button" className="duplicate-confirm"
              onClick={() => {
                duplicateDialog.current?.close();
                const form = document.querySelector<HTMLFormElement>(".resource-form");
                if (!form) return;
                const fields = new FormData(form);
                const link = parseResourceLink(panlink);
                if (link && (link.panType === "百度" || link.panType === "夸克")) {
                  fields.set("panlink", withShareAccessCode(link.panlink, accessCode.trim() || link.accessCode));
                }
                void save(fields, panType.trim() === "BT", true);
              }}>仍然添加</button>
          </div>
        </div>
      </dialog>
    </main>
  );
}
