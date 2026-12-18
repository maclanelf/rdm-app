"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { formatShareLinkForCopy, manualResourceStatuses, panTypes, parseResourceLink, resourceQueueSearchLimit, resourceQueueStatuses, type ManualResourceStatus, type ResourceQueueItem, type ResourceQueuePage, type ResourceQueueStatus } from "../../api/resources/resource-input";
import type { listActiveDownloads } from "../../api/rclone/queue";
import { formatBytes } from "./format-bytes";
import styles from "./drawer.module.css";

const queueDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function QueueTime({ value }: { value: string | null }) {
  if (!value) return "未记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "未记录" : <time dateTime={date.toISOString()}>{queueDate.format(date)}</time>;
}

const retryErrorMessages: Record<string, string> = {
  RESOURCE_NOT_RETRYABLE: "任务正在下载，不能重复提交。",
  RESOURCE_DOWNLOAD_ACTIVE: "任务已在队列中，请勿重复提交。",
  RESOURCE_NOT_FOUND: "资源不存在。",
  UNSUPPORTED_PAN_TYPE: "此盘类型不支持自动下载。",
  QUEUE_FULL: "下载队列已满，请稍后重试。",
  INVALID_SHARE: "保存的分享链接无效，无法重新下载。",
  INVALID_TRANSFER_DIR: "转存目录无效，无法重新下载。",
  INVALID_CONFIG: "WebDAV 配置无效，请检查设置。",
  INVALID_BAIDU_CONFIG: "百度网盘工具配置无效，请检查设置。",
  INVALID_QUARK_CONFIG: "夸克网盘工具配置无效，请检查设置。",
  DELETE_DISABLED: "重新下载需要开启对应网盘工具的远端清理选项。",
  TRANSFER_STATUS_UNAVAILABLE: "暂时无法确认远端转存目录，请稍后重试。",
};

function DownloadStatus({ children, retryId, title, onAccepted }: {
  children: ReactNode; retryId?: number; title: string; onAccepted?: () => void;
}) {
  const [state, setState] = useState<"idle" | "pending" | "accepted">("idle");
  const [message, setMessage] = useState("");
  const retryDialog = useRef<HTMLDialogElement>(null);
  const retryDialogId = useId();

  async function retry() {
    if (retryId === undefined || state !== "idle") return;
    retryDialog.current?.close();
    setState("pending");
    setMessage("");
    try {
      const response = await fetch("/api/downloads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry", resourceId: retryId }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        setMessage(retryErrorMessages[result?.error] || "无法重新下载，请稍后重试。");
        setState("idle");
        return;
      }
      setState("accepted");
      setMessage("已重新加入下载队列。");
      onAccepted?.();
    } catch {
      setMessage("无法重新下载，请稍后重试。");
      setState("idle");
    }
  }

  return <div className={styles.statusActions}>
    {children}
    {retryId !== undefined && <>
      <button type="button" className={styles.retryButton} disabled={state !== "idle"} aria-haspopup="dialog"
        aria-label={`${title}：重新下载`} onClick={() => retryDialog.current?.showModal()}>
        {state === "pending" ? "提交中…" : state === "accepted" ? "已提交" : "重新下载"}
      </button>
      <span role="status" className={`${styles.secondary} ${styles.retryMessage}`}>{message}</span>
      <dialog ref={retryDialog} className="duplicate-dialog" aria-labelledby={retryDialogId}
        aria-describedby={`${retryDialogId}-description`} onClose={(event) => event.stopPropagation()}>
        <div className="duplicate-dialog-content">
          <h3 id={retryDialogId}>确认重新下载</h3>
          <p className={styles.actionResource}>{title}</p>
          <p id={`${retryDialogId}-description`} className={styles.secondary}>确认后，此资源将重新加入下载队列。</p>
          <div className="duplicate-dialog-actions">
            <button type="button" autoFocus className="resource-reset" onClick={() => retryDialog.current?.close()}>取消</button>
            <button type="button" className="duplicate-confirm" onClick={() => void retry()}>确认重新下载</button>
          </div>
        </div>
      </dialog>
    </>}
  </div>;
}

const cleanupErrorMessages: Record<string, string> = {
  RESOURCE_CLEANUP_NOT_RETRYABLE: "清理正在进行，或记录状态已更新。",
  RESOURCE_DOWNLOAD_ACTIVE: "该目录正在被其他任务使用，请稍后重试。",
  RESOURCE_CLEANUP_UNAVAILABLE: "无法核验原转存目录，未执行删除。",
  DELETE_DISABLED: "对应网盘工具未开启远端清理。",
  BAIDU_CLEANUP_DIRECTORY_ID_MISMATCH: "无法确认百度目录的原始 ID，未执行删除。",
  BAIDU_WORKING_DIRECTORY_NOT_CONFIRMED: "百度工具未能确认工作目录，未执行删除。",
};

function CleanupStatus({ resourceId, title, remoteDeleted, canRetry, clearsEntireBin, error, onUpdated }: {
  resourceId: number; title: string; remoteDeleted: 0 | 1; canRetry: boolean; clearsEntireBin: boolean;
  error: string | null; onUpdated: () => void;
}) {
  const [state, setState] = useState<"idle" | "pending" | "done">("idle");
  const [message, setMessage] = useState<string>();
  const done = Boolean(remoteDeleted) || state === "done";

  async function cleanup() {
    if (clearsEntireBin && !window.confirm(`重试清理“${title}”会清空整个百度网盘回收站，其中的其他文件也将永久删除。是否继续？`)) return;
    setState("pending");
    setMessage("");
    try {
      const response = await fetch("/api/downloads", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cleanup", resourceId }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        setMessage(cleanupErrorMessages[result?.error] ?? (result?.error ? `远端清理失败（${result.error}）` : "远端清理失败，请稍后重试。"));
        setState("idle");
      } else {
        setState("done");
        setMessage("远端目录已清理。");
        onUpdated();
      }
    } catch {
      setMessage("远端清理失败，请稍后重试。");
      setState("idle");
    }
  }

  return <div className={styles.statusActions}>
    <span className="queue-status" data-tone={done ? "done" : "idle"} title={done ? undefined : "尚未确认远端清理完成"}>{done ? "已删除" : "未删除"}</span>
    {!done && canRetry && <button type="button" className={styles.retryButton} disabled={state === "pending"}
      aria-label={`${title}：重试远端清理`} onClick={() => void cleanup()}>
      {state === "pending" ? "清理中…" : "重试清理"}
    </button>}
    <span role="status" className={`${styles.secondary} ${styles.retryMessage}`}>
      {message ?? (!done && error ? cleanupErrorMessages[error] ?? `远端清理失败（${error}）` : "")}
    </span>
  </div>;
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState<{ value: string; copied: boolean }>();
  const currentFeedback = feedback?.value === value ? feedback : undefined;

  useEffect(() => {
    if (!currentFeedback?.copied) return;
    const timer = setTimeout(() => setFeedback(undefined), 1500);
    return () => clearTimeout(timer);
  }, [currentFeedback]);

  async function copy(button: HTMLButtonElement) {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // 局域网 HTTP 页面可能没有 Clipboard API；临时选区必须放在模态抽屉内。
      const field = document.createElement("textarea");
      field.value = value;
      field.readOnly = true;
      field.style.cssText = "position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none";
      (button.closest("dialog") ?? document.body).append(field);
      let copied = false;
      try {
        field.select();
        copied = document.execCommand("copy");
      } catch {
        // 复制仍不可用时，提示用户手动复制。
      } finally {
        field.remove();
        button.focus({ preventScroll: true });
      }
      if (!copied) {
        setFeedback({ value, copied: false });
        return;
      }
    }
    setFeedback({ value, copied: true });
  }

  return <>
    <button type="button" className={`${styles.retryButton} ${styles.copyButton}`}
      aria-label={`复制${label}`} title={`复制${label}`} onClick={(event) => void copy(event.currentTarget)}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        {currentFeedback?.copied
          ? <path className={styles.copyCheck} pathLength="1" d="m5 12 4 4L19 6" />
          : <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2" /></>}
      </svg>
    </button>
    <span role="status" className={currentFeedback?.copied === false ? styles.secondary : "sr-only"}>
      {currentFeedback && (currentFeedback.copied ? "已复制" : "复制失败，请手动复制")}
    </span>
  </>;
}

function CopyField({ label, value, copyValue = value, truncate = false }: {
  label: string; value: string; copyValue?: string; truncate?: boolean;
}) {
  return <div>
    <dt>{label}</dt>
    <dd>
      <div className={styles.copyField}>
        <span className={truncate ? styles.truncatedLink : undefined} title={truncate ? value : undefined}>{value || "未提供"}</span>
        {value && <CopyButton label={label} value={copyValue} />}
      </div>
    </dd>
  </div>;
}

function CopyableTitle({ value }: { value: string }) {
  return <div className={styles.titleField}>
    <p className={styles.title}>{value}</p>
    {value && <CopyButton label="资源名称" value={value} />}
  </div>;
}

function ShareDetails({ panlink, accessCode }: { panlink?: string | null; accessCode?: string | null }) {
  const link = panlink?.trim() ?? "";
  const code = accessCode?.trim() || parseResourceLink(link)?.accessCode || "";
  if (!link && !code) return null;

  return <dl className={styles.facts}>
    <CopyField label="盘链接" value={link} copyValue={formatShareLinkForCopy(link, code)} truncate />
    <CopyField label="验证码" value={code} />
  </dl>;
}

/** 管理原生模态抽屉的开关、资源状态筛选和页码，并将查询交给 ResourceQueue。 */
export default function DownloadDrawer() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ResourceQueueStatus>("全部");
  const [panType, setPanType] = useState("");
  const [search, setSearch] = useState("");
  const [savedPanTypes, setSavedPanTypes] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const typeOptions = [...new Set([...panTypes, ...savedPanTypes])];
  const q = search.trim();

  useLayoutEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    const body = document.body;
    const { scrollX, scrollY } = window;

    // 固定背景页面，兼容仅设置 overflow: hidden 仍会滚动的 WebView。
    body.style.setProperty("--queue-page-top", `${-scrollY}px`);
    root.classList.add("download-drawer-open");
    return () => {
      root.classList.remove("download-drawer-open");
      body.style.removeProperty("--queue-page-top");
      window.scrollTo(scrollX, scrollY);
    };
  }, [open]);

  useEffect(() => {
    // 支持直接访问锚点和后续锚点变化。已打开时保留用户当前筛选和页码。
    function openFromHash() {
      if (window.location.hash === "#download-queue" && !dialogRef.current?.open) {
        dialogRef.current?.showModal();
        setStatus("全部");
        setPanType("");
        setSearch("");
        setPage(1);
        setOpen(true);
      }
    }
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    return () => window.removeEventListener("hashchange", openFromHash);
  }, []);

  return (
    <>
      <button ref={triggerRef} type="button" aria-haspopup="dialog" aria-controls="download-drawer" aria-expanded={open}
        className="queue-trigger w-full justify-center sm:w-auto"
        onClick={() => {
          // 手动打开与锚点打开采用相同的默认筛选和起始页。
          dialogRef.current?.showModal();
          setStatus("全部");
          setPanType("");
          setSearch("");
          setPage(1);
          setOpen(true);
        }}>
        <span aria-hidden="true" className="queue-icon queue-icon-download" />
        下载队列
      </button>
      <dialog ref={dialogRef} id="download-drawer" aria-labelledby="download-drawer-title" className="download-drawer"
        onClick={(event) => {
          // 只响应落在对话框矩形之外的背景点击，保留内部空白区域和子控件交互。
          if (event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.clientX < bounds.left || event.clientX >= bounds.right || event.clientY < bounds.top || event.clientY >= bounds.bottom) {
            event.currentTarget.close();
          }
        }}
        onClose={() => {
          // 关闭按钮、背景点击和原生 Esc 关闭统一在这里同步状态并恢复焦点。
          // 若由队列锚点进入，只移除该锚点，保留查询参数和当前历史条目。
          setOpen(false);
          if (window.location.hash === "#download-queue") {
            window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
          }
          triggerRef.current?.focus({ preventScroll: true });
        }}>
        <div className="queue-shell">
          <header className="queue-header">
            <h2 id="download-drawer-title"><span aria-hidden="true" className="queue-icon queue-icon-download" />下载队列</h2>
            <button type="button" aria-label="关闭下载队列" onClick={() => dialogRef.current?.close()}
              className="queue-close"><span aria-hidden="true">×</span></button>
          </header>
          <div className={styles.filters} role="group" aria-label="下载队列筛选">
            <label>
              <span>下载状态</span>
              <select value={status} onChange={(event) => {
                setStatus(event.target.value as ResourceQueueStatus);
                setPage(1);
              }}>
                {resourceQueueStatuses.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label>
              <span>盘类型</span>
              <select value={panType} onChange={(event) => {
                setPanType(event.target.value);
                setPage(1);
              }}>
                <option value="">全部盘类型</option>
                {typeOptions.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label className={styles.search}>
              <span>搜索</span>
              <input type="search" placeholder="输入标题或别名" maxLength={resourceQueueSearchLimit}
                value={search} onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }} />
            </label>
          </div>
          {open && (status === "下载中"
            ? <div className="download-drawer-content"><ActiveDownloads panType={panType} q={q} /></div>
            : <ResourceQueue status={status} panType={panType} q={q} page={page} onPageChange={setPage} onTypesLoaded={setSavedPanTypes} />)}
        </div>
      </dialog>
    </>
  );
}

/** 展示资源 API 的分页状态。Rclone 进程内任务由下载接口单独提供。 */
function ResourceQueue({ status, panType, q, page, onPageChange, onTypesLoaded }: {
  status: ResourceQueueStatus;
  panType: string;
  q: string;
  page: number;
  onPageChange: (page: number) => void;
  onTypesLoaded: (types: string[]) => void;
}) {
  const params = new URLSearchParams({ status, page: String(page) });
  if (panType) params.set("panType", panType);
  if (q) params.set("q", q);
  const query = params.toString();
  const [result, setResult] = useState<{ query: string; status: ResourceQueueStatus; filtered: boolean; data: ResourceQueuePage } | null>(null);
  const [failedQuery, setFailedQuery] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [action, setAction] = useState<{ kind: "status" | "delete"; item: ResourceQueueItem } | null>(null);
  const [nextStatus, setNextStatus] = useState<ManualResourceStatus>("未下载");
  const [savingAction, setSavingAction] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionMessage, setActionMessage] = useState("");
  const actionDialog = useRef<HTMLDialogElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const data = result?.data;
  const current = result?.query === query;
  const failed = failedQuery === query;
  const pending = !current && !failed;

  useLayoutEffect(() => {
    if (action) actionDialog.current?.showModal();
  }, [action]);

  function openAction(kind: "status" | "delete", item: ResourceQueueItem) {
    if (item.status === "下载中") return;
    setAction({ kind, item });
    setNextStatus(item.status);
    setActionError("");
    setActionMessage("");
  }

  async function submitAction() {
    if (!action || savingAction) return;
    const { kind, item: { id, alias, status } } = action;
    const deleting = kind === "delete";
    if (!deleting && nextStatus === status) return;
    setSavingAction(true);
    setActionError("");
    const fallback = deleting ? "删除失败，请稍后重试。" : "无法更新下载状态，请稍后重试。";
    try {
      const response = deleting
        ? await fetch(`/api/resources?${new URLSearchParams({ id: String(id), alias: alias ?? "" })}`, { method: "DELETE" })
        : await fetch("/api/resources", {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, alias, status: nextStatus, expectedStatus: status }),
        });
      if (!response.ok) {
        if (response.status === 409) {
          setRefreshVersion((version) => version + 1);
          setActionError("记录已变更，或任务正在下载或清理。请关闭弹窗后重试。");
        } else {
          setActionError(fallback);
        }
        return;
      }
      setActionMessage(deleting ? "已删除资源记录。" : `已将下载状态改为“${nextStatus}”。`);
      setRefreshVersion((version) => version + 1);
      actionDialog.current?.close();
    } catch {
      setActionError(fallback);
    } finally {
      setSavingAction(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      try {
        const response = await fetch(`/api/resources?${query}`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const data: ResourceQueuePage = await response.json();
        if (!controller.signal.aborted) {
          setResult({ query, status, filtered: Boolean(panType || q), data });
          setFailedQuery(null);
          onTypesLoaded(data.panTypes);
          if (data.counts.下载中 > 0) timer = setTimeout(refresh, 2000);
        }
      } catch {
        // 主动取消不更新界面。
        if (!controller.signal.aborted) setFailedQuery(query);
      }
    }

    if (q) timer = setTimeout(refresh, 250);
    else void refresh();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, panType, q, status, onTypesLoaded, refreshVersion]);

  const displayedQuery = result?.query;
  useEffect(() => {
    // 新查询结果实际显示时才回到顶部，同一查询的轮询更新保留滚动位置。
    contentRef.current?.scrollTo(0, 0);
  }, [displayedQuery]);

  return (
    <>
      <div ref={contentRef} className="download-drawer-content" aria-busy={pending}>
        {data && <dl aria-label="资源状态统计" className={`${styles.summary} queue-results`} inert={!current} data-stale={!current}>
          {resourceQueueStatuses.map((value) => <div key={value} data-selected={value === status}>
            <dt>{value}</dt><dd>{data.counts[value]}</dd>
          </div>)}
        </dl>}
        {/* 尚无成功结果时显示骨架。切换查询时保留旧结果并标记过期，同时从辅助技术中隐藏。 */}
        {failed && <p role="status" className="queue-message">无法读取下载队列，请切换筛选或重新打开后再试。</p>}
        {actionMessage && <p role="status" className="queue-message">{actionMessage}</p>}
        {!data && pending && (
          <div className="queue-skeleton">
            <span className="sr-only" role="status">正在加载…</span>
            <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
          </div>
        )}
        {result && data && (data.items.length === 0 ? (
          <div key={result.query} className="queue-empty queue-results" data-stale={!current} aria-hidden={!current}>
            <span aria-hidden="true" className="queue-icon queue-icon-download" />
            <p>{result.filtered ? "没有符合筛选条件的资源。" : result.status === "全部" ? "暂无资源记录" : `暂无${result.status}的任务`}</p>
          </div>
        ) : (
          <ul key={result.query} aria-label={`${result.status}的任务`} inert={!current} data-stale={!current} className="queue-results queue-list">
            {data.items.map((item) => (
              <li key={item.id} className={styles.row}>
                  <div className={styles.heading}>
                  <CopyableTitle value={item.title} />
                  <DownloadStatus key={`${item.id}:${item.alias}:${item.status}:${item.updatetime}`}
                    retryId={item.status !== "下载中" ? item.id : undefined} title={item.title}
                    onAccepted={() => setRefreshVersion((version) => version + 1)}>
                     <button type="button" className={`queue-status ${styles.statusButton}`} disabled={item.status === "下载中"}
                       data-tone={item.status === "下载中" ? "active" : item.status === "已下载" ? "done" : "idle"}
                       aria-haspopup={item.status !== "下载中" ? "dialog" : undefined}
                       aria-label={item.status !== "下载中" ? `${item.status}，调整下载状态：${item.title}` : undefined}
                       onClick={() => openAction("status", item)}>{item.status}</button>
                   </DownloadStatus>
                   {item.status !== "下载中" && (
                     <button type="button" className={styles.deleteButton} aria-haspopup="dialog"
                       aria-label={`删除资源记录：${item.title}`} title="删除记录" onClick={() => openAction("delete", item)}>
                       <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                         <path d="M3 6h18M8 6V4h8v2m3 0-.9 14H5.9L5 6m4 4v6m6-6v6" />
                       </svg>
                     </button>
                   )}
                  </div>
                  {item.status === "转存失败" && <p className={styles.secondary}>
                    {(item.downloadError && transferErrorMessages[item.downloadError]) || "转存失败，可重新下载。"}
                    {item.downloadError && <> <code>{item.downloadError}</code></>}
                  </p>}
                <dl className={styles.facts}>
                  <div><dt>资源编号</dt><dd>#{item.id}</dd></div>
                  <div><dt>盘类型</dt><dd><span className="queue-status">{item.panType}</span></dd></div>
                  <div><dt>别名</dt><dd>{item.alias ? <code>{item.alias}</code> : "未分配"}</dd></div>
                  {item.status === "已下载" && <div><dt>远端清理</dt><dd>
                    <CleanupStatus key={`${item.id}:${item.alias}`} resourceId={item.id} title={item.title}
                      remoteDeleted={item.remoteDeleted} error={item.downloadError} clearsEntireBin={item.panType === "百度"}
                      canRetry={Boolean(item.alias && item.hasTransferCheckpoint && (item.panType === "百度" || item.panType === "夸克"))}
                      onUpdated={() => setRefreshVersion((version) => version + 1)} />
                  </dd></div>}
                  <div><dt>创建时间</dt><dd><QueueTime value={item.createtime} /></dd></div>
                  <div><dt>更新时间</dt><dd><QueueTime value={item.updatetime} /></dd></div>
                </dl>
                <ShareDetails panlink={item.panlink} accessCode={item.accessCode} />
                {item.panType === "BT" && <p className={styles.secondary}>{item.hasBTFile
                  ? <a href={`/api/resources?btFile=${item.id}`} download className="underline">下载 BT 文件{item.btFileName && `：${item.btFileName}`}</a>
                  : "未保存 BT 文件"}</p>}
              </li>
            ))}
          </ul>
        ))}
      </div>
      {/* 分页仅使用当前查询的服务端页码和总页数，避免在加载或失配时沿用旧结果翻页。 */}
      <nav aria-label="下载队列分页" className="download-drawer-footer">
        <button type="button" disabled={!current || !data || data.page <= 1} onClick={() => data && onPageChange(data.page - 1)}>上一页</button>
        <p aria-live="polite">
          {pending ? "正在加载…" : current && data ? `第 ${data.page} / ${data.totalPages} 页` : "加载失败"}
          <span>{current && data && `共 ${data.total} 条`}</span>
        </p>
        <button type="button" disabled={!current || !data || data.page >= data.totalPages} onClick={() => data && onPageChange(data.page + 1)}>下一页</button>
      </nav>
      <dialog ref={actionDialog} className={`duplicate-dialog ${styles.actionDialog}`} aria-labelledby="queue-action-title" aria-describedby="queue-action-description"
        onCancel={(event) => { if (savingAction) event.preventDefault(); }}
        onClose={(event) => {
          event.stopPropagation();
          if (!event.currentTarget.open) setAction(null);
        }}>
        <div className="duplicate-dialog-content">
          <h3 id="queue-action-title">{action?.kind === "delete" ? "确认删除资源" : "调整下载状态"}</h3>
          <p className={styles.actionResource}>{action?.item.title}</p>
          <p id="queue-action-description" className={styles.secondary}>{action?.kind === "delete"
            ? "将删除资源记录及其本地下载目录和文件。此操作不可撤销。"
            : "仅修改记录状态，不会开始下载或更改文件。"}</p>
          {action?.kind === "status" && <label className={styles.actionField}>
            <span>下载状态</span>
            <select value={nextStatus} disabled={savingAction}
              onChange={(event) => setNextStatus(event.target.value as ManualResourceStatus)}>
              {manualResourceStatuses.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>}
          {actionError && <p role="alert" className={styles.actionError}>{actionError}</p>}
          <div className="duplicate-dialog-actions">
            <button type="button" autoFocus className="resource-reset" disabled={savingAction}
              onClick={() => actionDialog.current?.close()}>取消</button>
            <button type="button" className={action?.kind === "delete" ? styles.confirmDelete : "duplicate-confirm"}
              onClick={() => void submitAction()}
              disabled={savingAction || !action || (action.kind === "status" && nextStatus === action.item.status)}>
              {action?.kind === "delete" ? (savingAction ? "删除中…" : "确认删除") : (savingAction ? "保存中…" : "保存状态")}
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}

const transferErrorMessages: Record<string, string> = {
  BAIDU_SHARE_CODE_REJECTED: "百度网盘拒绝了提取码。",
  BAIDU_SHARE_UNAVAILABLE: "百度分享不存在或已失效。",
  "BAIDU_SHARE_ERRNO_-12": "百度分享链接不存在或已失效。",
  BAIDU_SHARE_STOKEN_OR_PAGE_ERROR: "无法读取百度分享页，请检查 STOKEN 和 BaiduPCS-Go 版本。",
  BAIDU_SHARE_VERIFICATION_REQUIRED: "百度要求额外验证，请在网页端确认。",
  BAIDU_SHARE_FILE_LIMIT: "分享中的文件数超过账号单次转存上限。",
  BAIDU_SHARE_FILE_CONFLICT: "目标目录已有重复文件。",
  BAIDU_SHARE_QUERY_FAILED: "查询百度分享内容失败。",
  BAIDU_SHARE_REQUEST_FAILED: "请求百度网盘失败。",
  BAIDU_SHARE_METADATA_FAILED: "百度未返回转存所需的分享元数据。",
  BAIDU_SHARE_RESPONSE_INVALID: "百度返回了工具无法解析的响应。",
  BAIDU_SHARE_ARGUMENT_REJECTED: "BaiduPCS-Go 拒绝了链接或提取码格式。",
  BAIDU_SHARE_TRANSFER_REJECTED: "BaiduPCS-Go 报告转存失败，但未返回可识别的原因。",
  BAIDU_TRANSFER_NOT_CONFIRMED: "BaiduPCS-Go 未确认转存成功。",
  BAIDU_TRANSFER_DIR_NOT_SELECTED: "BaiduPCS-Go 未能确认切换到目标目录，未开始转存。",
  BAIDU_RECYCLE_DELETE_NOT_CONFIRMED: "本地文件已保存，但百度回收站里的本次转存目录未确认永久删除。可在百度网盘回收站核对该目录。",
  BAIDU_RECYCLE_LIST_UNREADABLE: "无法读取百度回收站列表，未能确认远端清理结果。",
  TRANSFER_WEBDAV_PREFLIGHT_FAILED: "转存前的 WebDAV 检查失败，尚未调用网盘工具。",
  TRANSFER_DIR_NOT_EMPTY: "目标目录已有文件，未开始转存。",
};

function ActiveDownloads({ panType, q }: { panType: string; q: string }) {
  const [jobs, setJobs] = useState<ReturnType<typeof listActiveDownloads> | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let polling: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh(controller: AbortController) {
      if (controller.signal.aborted || document.visibilityState !== "visible") return;
      try {
        const response = await fetch("/api/downloads?progress=active", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const jobs: ReturnType<typeof listActiveDownloads> = await response.json();
        if (!controller.signal.aborted) {
          setJobs(jobs);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted && document.visibilityState === "visible") {
          timer = setTimeout(() => void refresh(controller), 2000);
        }
      }
    }

    function stopPolling() {
      polling?.abort();
      polling = undefined;
      clearTimeout(timer);
    }

    function syncVisibility() {
      if (document.visibilityState !== "visible") stopPolling();
      else if (!polling) {
        polling = new AbortController();
        void refresh(polling);
      }
    }

    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stopPolling();
    };
  }, []);

  if (!jobs) return <p role="status" className="queue-message">{failed ? "无法读取实时下载队列，正在重试。" : "正在读取下载任务…"}</p>;
  const keyword = q.toLowerCase();
  const matches = jobs.filter((job) => (!panType || job.panType === panType) &&
    (!keyword || (job.title || job.path).toLowerCase().includes(keyword) || job.alias?.toLowerCase().includes(keyword)));
  const activeCount = matches.filter((job) => job.status !== "failed").length;

  return (
    <>
      {failed && <p role="status" className="queue-message">实时更新暂时失败，显示上次结果，正在重试。</p>}
      {!failed && matches.length === 0 && <p role="status" className="queue-message">{panType || q ? "没有符合筛选条件的执行中任务。" : "暂无执行中的任务。"}</p>}
      {matches.length > 0 && <p className="queue-message">执行中：{activeCount} 项{matches.length > activeCount && `，最近失败：${matches.length - activeCount} 项`}</p>}
      {matches.length > 0 && <ul aria-label="实时下载任务及近期失败" className="queue-list">
        {matches.map((job) => {
          const taskFailed = job.status === "failed";
          const transferring = job.phase === "transfer";
          const cleaning = job.deletion === "pending" && job.percent === 100;
          const stage = taskFailed ? (job.deletion === "failed" ? "远端清理失败" : transferring ? "转存失败" : "下载失败")
            : transferring ? "转存中" : cleaning ? "核验并清理远端" : "下载中";
          const name = job.title || job.path;
          return <li key={job.id} className={styles.row}>
            <div className={styles.heading}>
              <CopyableTitle value={name} />
              <DownloadStatus retryId={taskFailed ? job.resourceId : undefined} title={name}>
                <span className="queue-status" data-tone={taskFailed ? "idle" : "active"}>{stage}</span>
              </DownloadStatus>
            </div>
            {taskFailed && <p className={styles.secondary}>
              {(job.error && transferErrorMessages[job.error]) || `${stage}，可重新下载。`}{job.error && <> <code>{job.error}</code></>}
            </p>}
            {job.title && job.title !== job.path && <p className={styles.secondary}>远端路径：{job.path}</p>}
            {(job.panType || job.alias) && <dl className={styles.facts}>
              {job.panType && <div><dt>盘类型</dt><dd><span className="queue-status">{job.panType}</span></dd></div>}
              {job.alias && <div><dt>别名</dt><dd><code>{job.alias}</code></dd></div>}
            </dl>}
            <ShareDetails panlink={job.panlink} accessCode={job.accessCode} />
            {!taskFailed && !transferring && <>
              <div className={styles.progressBlock}>
                <div className={styles.progressLabel}><span>{cleaning ? "下载完成" : "传输进度"}</span><strong>{job.percent === null ? (job.bytes > 0 || job.speed > 0 ? "总大小未知" : "等待进度") : `${job.percent}%`}</strong></div>
                <progress className={styles.progress} max={100} value={job.percent ?? undefined} aria-label={`${name} 下载进度`} />
              </div>
              <dl className={styles.facts}>
                <div><dt>已传输</dt><dd>{formatBytes(job.bytes)}{job.totalBytes !== undefined && ` / ${formatBytes(job.totalBytes)}`}</dd></div>
                <div><dt>速度</dt><dd>{cleaning ? "已停止传输" : `${formatBytes(job.speed)}/s`}</dd></div>
              </dl>
            </>}
          </li>;
        })}
      </ul>}
    </>
  );
}
