"use client";

import { useEffect, useRef, useState } from "react";
import { panTypes, resourceQueueSearchLimit, resourceQueueStatuses, type ResourceQueuePage, type ResourceQueueStatus } from "../../api/resources/resource-input";
import type { listActiveDownloads } from "../../api/rclone/queue";
import styles from "./drawer.module.css";

const queueDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const transferNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

function QueueTime({ value }: { value: string | null }) {
  if (!value) return "未记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "未记录" : <time dateTime={date.toISOString()}>{queueDate.format(date)}</time>;
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${transferNumber.format(bytes)} ${units[unit]}`;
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
  const contentRef = useRef<HTMLDivElement>(null);
  const data = result?.data;
  const current = result?.query === query;
  const failed = failedQuery === query;
  const pending = !current && !failed;

  useEffect(() => {
    // 切换筛选或页码时加载一次，关闭抽屉时取消请求。
    const controller = new AbortController();

    async function refresh() {
      try {
        const response = await fetch(`/api/resources?${query}`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const data: ResourceQueuePage = await response.json();
        if (!controller.signal.aborted) {
          setResult({ query, status, filtered: Boolean(panType || q), data });
          setFailedQuery(null);
          onTypesLoaded(data.panTypes);
        }
      } catch {
        // 主动取消不更新界面。
        if (!controller.signal.aborted) setFailedQuery(query);
      }
    }

    const timer = q ? setTimeout(refresh, 250) : undefined;
    if (!q) void refresh();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, panType, q, status, onTypesLoaded]);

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
                  <p className={styles.title}>{item.title}</p>
                  <span className="queue-status" data-tone={item.status === "下载中" ? "active" : item.status === "已下载" ? "done" : "idle"}>{item.status}</span>
                </div>
                <dl className={styles.facts}>
                  <div><dt>资源编号</dt><dd>#{item.id}</dd></div>
                  <div><dt>盘类型</dt><dd><span className="queue-status">{item.panType}</span></dd></div>
                  <div><dt>别名</dt><dd>{item.alias ? <code>{item.alias}</code> : "未分配"}</dd></div>
                  {item.status === "已下载" && <div><dt>远端清理</dt><dd>
                    <span className="queue-status" data-tone={item.remoteDeleted ? "done" : "idle"}>{item.remoteDeleted ? "已删除" : "未确认删除"}</span>
                  </dd></div>}
                  <div><dt>创建时间</dt><dd><QueueTime value={item.createtime} /></dd></div>
                  <div><dt>更新时间</dt><dd><QueueTime value={item.updatetime} /></dd></div>
                </dl>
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
    </>
  );
}

const transferErrorMessages: Record<string, string> = {
  BAIDU_SHARE_CODE_REJECTED: "百度网盘拒绝了提取码。",
  BAIDU_SHARE_UNAVAILABLE: "百度分享不存在或已失效。",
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
        const response = await fetch("/api/downloads?progress=active&includeFailures=true", { signal: controller.signal, cache: "no-store" });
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
      {matches.length > 0 && <p className="queue-message">执行中：{activeCount} 项{matches.length > activeCount && `，最近转存失败：${matches.length - activeCount} 项`}</p>}
      {matches.length > 0 && <ul aria-label="实时下载任务及近期转存失败" className="queue-list">
        {matches.map((job) => {
          const transferFailed = job.status === "failed";
          const transferring = job.phase === "transfer";
          const cleaning = job.deletion === "pending" && job.percent === 100;
          const stage = transferFailed ? "转存失败" : transferring ? "转存中" : cleaning ? "核验并清理远端" : "下载中";
          const name = job.title || job.path;
          return <li key={job.id} className={styles.row}>
            <div className={styles.heading}>
              <p className={styles.title}>{name}</p>
              <span className="queue-status" data-tone={transferFailed ? "idle" : "active"}>{stage}</span>
            </div>
            {transferFailed && <p className={styles.secondary}>
              {(job.error && transferErrorMessages[job.error]) || "转存未完成。"}{job.error && <> <code>{job.error}</code></>}
            </p>}
            {job.title && job.title !== job.path && <p className={styles.secondary}>远端路径：{job.path}</p>}
            {(job.panType || job.alias) && <dl className={styles.facts}>
              {job.panType && <div><dt>盘类型</dt><dd><span className="queue-status">{job.panType}</span></dd></div>}
              {job.alias && <div><dt>别名</dt><dd><code>{job.alias}</code></dd></div>}
            </dl>}
            {!transferring && <>
              {job.percent !== null && <progress className={styles.progress} max={100} value={job.percent} aria-label={`${name} 下载进度`} />}
              <dl className={styles.facts}>
                <div><dt>进度</dt><dd>{job.percent === null ? "未知" : `${job.percent}%`}</dd></div>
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
