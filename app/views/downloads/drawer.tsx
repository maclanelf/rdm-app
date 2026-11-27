"use client";

import { useEffect, useRef, useState } from "react";
import { resourceQueueStatuses, type ResourceQueuePage, type ResourceQueueStatus } from "../../api/resources/resource-input";
import type { listActiveDownloads } from "../../api/rclone/queue";

/** 管理原生模态抽屉的开关、资源状态筛选和页码，并将查询交给 ResourceQueue。 */
export default function DownloadDrawer() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ResourceQueueStatus>("全部");
  const [page, setPage] = useState(1);

  useEffect(() => {
    // 支持直接访问锚点和后续锚点变化。已打开时保留用户当前筛选和页码。
    function openFromHash() {
      if (window.location.hash === "#download-queue" && !dialogRef.current?.open) {
        dialogRef.current?.showModal();
        setStatus("全部");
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
          <label className="queue-filter">
            下载状态
            <span className="queue-select">
              <select value={status} onChange={(event) => {
                // 新筛选的页数可能较少，从第一页重新请求。
                setStatus(event.target.value as ResourceQueueStatus);
                setPage(1);
              }}>
                {resourceQueueStatuses.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </span>
          </label>
          {open && (status === "下载中"
            ? <div className="download-drawer-content"><ActiveDownloads /></div>
            : <ResourceQueue status={status} page={page} onPageChange={setPage} />)}
        </div>
      </dialog>
    </>
  );
}

/** 展示资源 API 的分页状态。Rclone 进程内任务由下载接口单独提供。 */
function ResourceQueue({ status, page, onPageChange }: {
  status: ResourceQueueStatus;
  page: number;
  onPageChange: (page: number) => void;
}) {
  // 用状态与页码组成查询标识。成功结果和失败标记各自关联请求，避免把旧响应当成当前页。
  const query = new URLSearchParams({ status, page: String(page) }).toString();
  const [result, setResult] = useState<{ query: string; status: ResourceQueueStatus; data: ResourceQueuePage } | null>(null);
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
          setResult({ query, status, data });
          setFailedQuery(null);
        }
      } catch {
        // 主动取消不更新界面。
        if (!controller.signal.aborted) setFailedQuery(query);
      }
    }

    void refresh();
    return () => controller.abort();
  }, [query, status]);

  const displayedQuery = result?.query;
  useEffect(() => {
    // 新查询结果实际显示时才回到顶部，同一查询的轮询更新保留滚动位置。
    contentRef.current?.scrollTo(0, 0);
  }, [displayedQuery]);

  return (
    <>
      <div ref={contentRef} className="download-drawer-content" aria-busy={pending}>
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
            <p>{result.status === "全部" ? "暂无资源记录" : `暂无${result.status}的任务`}</p>
          </div>
        ) : (
          // 任务行展示资源标题、网盘类型、可选别名和资源状态，状态样式由 data-tone 选择。
          <ul key={result.query} aria-label={`${result.status}的任务`} aria-hidden={!current} data-stale={!current} className="queue-results queue-list">
            {data.items.map((item) => (
              <li key={item.id} className="queue-row">
                <div className="queue-row-copy">
                  <p>{item.title}</p>
                  <div className="queue-meta"><span>{item.panType}</span>{item.alias && <code>{item.alias}</code>}</div>
                  {current && item.panType === "BT" && (item.hasBTFile
                    ? <a href={`/api/resources?btFile=${item.id}`} download className="underline">下载 BT 文件</a>
                    : <span>未保存 BT 文件</span>)}
                </div>
                <span className="queue-status" data-tone={item.status === "下载中" ? "active" : item.status === "已下载" ? "done" : "idle"}>{item.status}</span>
                {item.status === "已下载" && (
                  <span className="queue-status" data-tone={item.remoteDeleted ? "done" : "idle"}>
                    {item.remoteDeleted ? "远端已删除" : "未确认远端删除"}
                  </span>
                )}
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

function ActiveDownloads() {
  const [jobs, setJobs] = useState<ReturnType<typeof listActiveDownloads> | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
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
        if (!controller.signal.aborted) timer = setTimeout(refresh, 2000);
      }
    }

    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  if (failed) return <p role="status" className="queue-message">无法读取实时下载进度，正在重试。</p>;
  if (!jobs?.length) return (
    <p role="status" className="queue-message">{jobs ? "暂无下载中的任务" : "正在读取下载任务…"}</p>
  );

  return (
    <ul aria-label="实时下载任务" className="queue-list">
      {jobs.map((job) => (
        <li key={job.id} className="queue-row">
          <div className="queue-row-copy">
            <p title={job.path}>{job.path}</p>
            {job.percent !== null && <progress className="w-full" max={100} value={job.percent} aria-label={`${job.path} 下载进度`} />}
          </div>
          <span className="queue-status" data-tone="active">
            {job.phase === "transfer" ? "转存中" : job.percent === null ? "下载中" : `${job.percent}%`}
          </span>
        </li>
      ))}
    </ul>
  );
}
