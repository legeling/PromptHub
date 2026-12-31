import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  ResolveSkillSameNameConflictResult,
  SkillSameNameConflictInfo,
} from "@prompthub/shared/types";
import { AlertCircleIcon, CheckCircle2Icon, Loader2Icon } from "lucide-react";
import {
  FAILED,
  RESOLVED,
  RETRY,
  RUNNING,
  planSkillConflicts,
  resolveSkillConflicts,
  uniqueConflictTargets,
  type ConflictAction,
  type ConflictProgress,
} from "../../services/skill-conflict-batch";
import { formatSkillConflictError } from "../../services/skill-platform-error";
import { Checkbox } from "../ui/Checkbox";
import { Modal } from "../ui/Modal";
import { PlatformIcon } from "../ui/PlatformIcon";
import {
  SkillSameNameComparisonCards,
  SkillSameNameDecisionActions,
} from "./SkillSameNameComparisonCards";
import styles from "./SkillSameNameConflictDialog.module.css";

interface SkillSameNameConflictDialogProps {
  isOpen: boolean;
  conflicts: SkillSameNameConflictInfo[];
  onClose: () => void;
  onResolved: (
    results: ResolveSkillSameNameConflictResult[],
  ) => void | Promise<void>;
}

const KEEP_AGENT = "keep_agent";
const ICON_SIZE = 18;
const SUMMARY_LIMIT = 4;
const LABEL_SEPARATOR = " · ";

type SessionProps = Omit<SkillSameNameConflictDialogProps, "isOpen">;
type Conflict = SkillSameNameConflictInfo;

interface SessionControls {
  active: MutableRefObject<boolean>;
  locked: MutableRefObject<boolean>;
  refreshError: string;
  notify: (results: ResolveSkillSameNameConflictResult[]) => Promise<void>;
  close: () => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

interface Batch extends Pick<
  SessionControls,
  "busy" | "refreshError" | "close"
> {
  progress: ReadonlyMap<string, ConflictProgress>;
  selected: ReadonlySet<string>;
  setSelected: (next: Set<string>) => void;
  submit: (action: ConflictAction) => Promise<void>;
}

/**
 * 每次打开时独立管理执行记录。相同 Skill 的刷新不会清空成功列表或扩大选中范围。
 * @throws {never} 没有目标时不显示弹窗。
 */
export function SkillSameNameConflictDialog({
  isOpen,
  conflicts,
  ...callbacks
}: SkillSameNameConflictDialogProps): JSX.Element | null {
  if (!isOpen || !conflicts.length) {
    return null;
  }

  return (
    <ConflictSession
      key={conflicts[0].skillId}
      conflicts={uniqueConflictTargets(conflicts)}
      {...callbacks}
    />
  );
}

/**
 * 刷新列表不属于写文件操作。即使刷新失败，也要锁定已经成功的目标。
 * @throws {never} 单独展示刷新错误，避免触发重复写入。
 */
function useConflictSession(view: SessionProps): SessionControls {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const locked = useRef(false);
  const active = useRef(true);

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const notify: SessionControls["notify"] = async (results) => {
    if (!active.current || !results.length) {
      return;
    }

    try {
      await view.onResolved(results);
      if (!active.current) {
        return;
      }

      setRefreshError("");
      if (view.conflicts.length === 1) {
        view.onClose();
      }
    } catch {
      if (active.current) {
        setRefreshError(t("skill.sameNameConflict.refreshFailed"));
      }
    }
  };

  return {
    active,
    locked,
    refreshError,
    notify,
    close: (): void => {
      if (!locked.current) {
        view.onClose();
      }
    },
    busy,
    setBusy,
  };
}

/**
 * 从当前选择移除已成功的目标，避免后续修改原 Set。
 * @throws {never} 仅复制标识。
 */
function withoutTarget(previous: Set<string>, id: string): Set<string> {
  const next = new Set(previous);
  next.delete(id);

  return next;
}

/**
 * 提交前冻结本次选择，并同步加锁，防止连续点击产生重复备份。
 * @throws {never} 写入错误由每行结果承接。
 */
function useConflictBatch(view: SessionProps): Batch {
  const session = useConflictSession(view);
  const { active, locked, setBusy } = session;
  const [progress, setProgress] = useState(new Map<string, ConflictProgress>());
  const [selected, setSelected] = useState(
    () => new Set([view.conflicts[0].platformId]),
  );

  const update = (id: string, state: ConflictProgress): void => {
    if (!active.current) {
      return;
    }

    setProgress((previous) => new Map(previous).set(id, state));
    if (state.status === RESOLVED) {
      setSelected((previous) => withoutTarget(previous, id));
    }
  };

  const submit = async (action: ConflictAction): Promise<void> => {
    const plan = planSkillConflicts(view.conflicts, selected, progress, action);
    if (locked.current || !plan.length) {
      return;
    }

    locked.current = true;
    setBusy(true);

    try {
      const results = await resolveSkillConflicts(
        plan,
        update,
        (request) => window.api.skill.resolveSameNameConflict(request),
        () => active.current,
      );
      await session.notify(results);
    } finally {
      locked.current = false;
      if (active.current) {
        setBusy(false);
      }
    }
  };

  return {
    progress,
    selected,
    setSelected,
    busy: session.busy,
    refreshError: session.refreshError,
    submit,
    close: session.close,
  };
}

/**
 * 区分保留原件、已替换与失败，重试前可直接确认原决定。
 * @throws {never} 仅使用本地化提示，避免暴露写盘异常原文。
 */
function RowStatus({ state }: { state?: ConflictProgress }): JSX.Element {
  const { t } = useTranslation();

  if (!state) {
    return (
      <span className={styles.pending}>
        {t("skill.sameNameConflict.pending")}
      </span>
    );
  }

  if (state.status === RUNNING) {
    return (
      <span className={styles.status}>
        <Loader2Icon
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 animate-spin"
        />
        {t("skill.sameNameConflict.running")}
      </span>
    );
  }

  if (state.status === FAILED) {
    let label = t("skill.sameNameConflict.failedReplace");
    if (state.decision === KEEP_AGENT) {
      label = t("skill.sameNameConflict.failedKeep");
    }

    const reason = formatSkillConflictError(state.error, t);
    const message = [label, reason].join(LABEL_SEPARATOR);
    return (
      <span className={styles.failure}>
        <AlertCircleIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        <span title={message}>{message}</span>
      </span>
    );
  }

  let label = t("skill.sameNameConflict.replaced");
  if (state.result.decision === KEEP_AGENT) {
    label = t("skill.sameNameConflict.kept");
  }

  return (
    <span className={styles.success}>
      <CheckCircle2Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      {label}
    </span>
  );
}

interface TargetProps {
  item: Conflict;
  multiple: boolean;
  batch: Batch;
  preview: Conflict;
  setPreview: (id: string) => void;
}

/**
 * 单目标直接显示名称，多目标让图标与名称共享可点击区域。
 * @throws {never} 切换选择不会提交裁决。
 */
function TargetIdentity({
  item,
  batch,
  setPreview,
  multiple,
}: Omit<TargetProps, "preview">): JSX.Element {
  const { platformId, platformName } = item;
  const name = (
    <span className={styles.name}>
      <PlatformIcon
        platformId={platformId}
        aria-hidden="true"
        className="shrink-0"
        size={ICON_SIZE}
      />
      <span>{platformName}</span>
    </span>
  );
  if (!multiple) {
    return name;
  }

  const toggle = (checked: boolean): void => {
    const next = new Set(batch.selected);
    if (checked) {
      next.add(platformId);
      setPreview(platformId);
    } else {
      next.delete(platformId);
    }

    batch.setSelected(next);
  };

  return (
    <Checkbox
      className={styles.identity}
      label={name}
      checked={batch.selected.has(platformId)}
      disabled={
        batch.busy || batch.progress.get(platformId)?.status === RESOLVED
      }
      onChange={toggle}
    />
  );
}

/**
 * 预览与勾选使用独立的控件。查看另一份原件不能改变待写入的目标。
 * @throws {never} 只更改本地选择。
 */
function TargetRow(props: TargetProps): JSX.Element {
  const { item, batch, preview, setPreview, multiple } = props;
  const { t } = useTranslation();
  const { platformId, platformName } = item;
  const state = batch.progress.get(platformId);
  const done = state?.status === RESOLVED;
  const comparing = multiple && !done && preview.platformId === platformId;

  return (
    <li
      className={styles.target}
      data-selected={multiple && batch.selected.has(platformId)}
      data-disabled={batch.busy || done}
      data-preview={comparing}
    >
      <TargetIdentity {...props} />
      <div aria-live="polite" className={styles.result}>
        <RowStatus state={state} />
      </div>
      {multiple && !done && (
        <button
          type="button"
          className={styles.link}
          aria-pressed={comparing}
          disabled={batch.busy}
          aria-label={t("skill.sameNameConflict.compare", {
            name: platformName,
          })}
          onClick={() => setPreview(platformId)}
        >
          {t("skill.sameNameConflict.compareAction")}
        </button>
      )}
    </li>
  );
}

interface SelectionProps {
  conflicts: Conflict[];
  batch: Batch;
  available: Conflict[];
  preview: Conflict;
  setPreview: (id: string) => void;
}

/**
 * 只统计仍可处理的目标，已完成项不再进入全选范围。
 * @throws {never} 不发起写入。
 */
function SelectionToolbar({
  conflicts,
  batch,
  available,
  preview,
  headingId,
}: Omit<SelectionProps, "setPreview"> & { headingId: string }): JSX.Element {
  const { t } = useTranslation();
  const ids = available.map((item) => item.platformId);
  const count = ids.filter((id) => batch.selected.has(id)).length;

  return (
    <div className={styles.toolbar}>
      <strong id={headingId} className={styles.skillName}>
        {preview.skillName}
      </strong>
      {available.length > 0 && conflicts.length > 1 && (
        <>
          <span>
            {t("skill.sameNameConflict.selection", {
              count,
              total: available.length,
            })}
          </span>
          <button
            type="button"
            className={styles.link}
            disabled={batch.busy || count === available.length}
            onClick={() => batch.setSelected(new Set(ids))}
          >
            {t("skill.sameNameConflict.selectAll")}
          </button>
          <button
            type="button"
            className={styles.link}
            disabled={batch.busy || !count}
            onClick={() => batch.setSelected(new Set())}
          >
            {t("skill.sameNameConflict.clear")}
          </button>
        </>
      )}
    </div>
  );
}

/**
 * 批量快捷操作只影响未完成的目标，已完成项保留在同一列表中供核对。
 * @throws {never} 不发出写入请求。
 */
function TargetList({
  conflicts,
  batch,
  available,
  preview,
  setPreview,
}: SelectionProps): JSX.Element {
  const headingId = useId();

  return (
    <section className={styles.targets} aria-labelledby={headingId}>
      <SelectionToolbar
        headingId={headingId}
        conflicts={conflicts}
        batch={batch}
        available={available}
        preview={preview}
      />
      <ul className={styles.list}>
        {conflicts.map((item) => (
          <TargetRow
            key={item.platformId}
            item={item}
            multiple={conflicts.length > 1}
            batch={batch}
            preview={preview}
            setPreview={setPreview}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * 显示本批目标并按原决定重试，不将其它选中项加入重试。
 * @throws {never} 交由批处理服务报告错误。
 */
function SelectionSummary({
  batch,
  selected,
  multiple,
}: {
  batch: Batch;
  selected: Conflict[];
  multiple: boolean;
}): JSX.Element | null {
  const { t } = useTranslation();
  const failed = selected.filter(
    (item) => batch.progress.get(item.platformId)?.status === FAILED,
  );

  if (!multiple && !failed.length) {
    return null;
  }

  let summary = t("skill.sameNameConflict.none");
  if (selected.length) {
    const names = selected
      .slice(0, SUMMARY_LIMIT)
      .map((item) => item.platformName)
      .join(LABEL_SEPARATOR);
    summary = t("skill.sameNameConflict.scope", { names });
    if (selected.length > SUMMARY_LIMIT) {
      summary = t("skill.sameNameConflict.scopeMore", {
        names,
        count: selected.length - SUMMARY_LIMIT,
      });
    }
  }

  return (
    <div className={styles.summary}>
      {multiple && (
        <span className={styles.summaryText} title={summary}>
          {summary}
        </span>
      )}
      {failed.length > 0 && (
        <button
          type="button"
          className={styles.retry}
          disabled={batch.busy}
          onClick={() => void batch.submit(RETRY)}
        >
          {t("skill.sameNameConflict.retry", { count: failed.length })}
        </button>
      )}
    </div>
  );
}

/**
 * 在决定按钮旁标明实际生效的 Agent。重试只针对勾选的失败项。
 * @throws {never} 提交由当前弹窗统一管理。
 */
function BatchActions({
  batch,
  available,
  conflicts,
}: Pick<SelectionProps, "batch" | "available" | "conflicts">): JSX.Element {
  const { t } = useTranslation();
  const doneRef = useRef<HTMLButtonElement>(null);
  const complete = available.length === 0;
  const selected = available.filter((item) =>
    batch.selected.has(item.platformId),
  );

  // 等待刷新结束再转移焦点，禁用时调用 focus 不生效。
  useLayoutEffect(() => {
    if (complete && !batch.busy) {
      doneRef.current?.focus();
    }
  }, [complete, batch.busy]);

  return (
    <>
      {!complete && (
        <>
          <SelectionSummary
            batch={batch}
            selected={selected}
            multiple={conflicts.length > 1}
          />
          <SkillSameNameDecisionActions
            disabled={batch.busy || !selected.length}
            onSelectDecision={(decision) => void batch.submit(decision)}
          />
        </>
      )}
      {batch.progress.size > 0 && (
        <button
          type="button"
          ref={doneRef}
          className={styles.done}
          data-complete={complete}
          disabled={batch.busy}
          onClick={batch.close}
        >
          {t("skill.sameNameConflict.done")}
        </button>
      )}
    </>
  );
}

/**
 * 将当前对比对象与单选快捷操作放在一起，避免与批量范围混淆。
 * @throws {never} 只切换选择。
 */
function Comparison({
  batch,
  preview,
  available,
  conflicts,
}: Omit<SelectionProps, "setPreview">): JSX.Element {
  const { t } = useTranslation();

  return (
    <>
      {conflicts.length > 1 && (
        <div className={styles.preview}>
          <strong>{preview.platformName}</strong>
          {available.length > 1 && (
            <button
              type="button"
              disabled={batch.busy}
              className={styles.link}
              onClick={() => batch.setSelected(new Set([preview.platformId]))}
            >
              {t("skill.sameNameConflict.only", {
                name: preview.platformName,
              })}
            </button>
          )}
        </div>
      )}
      <SkillSameNameComparisonCards
        agentVariant={preview.agentVariant}
        libraryVariant={preview.libraryVariant}
      />
    </>
  );
}

/**
 * 多目标处理结束后保留回执，单目标沿用成功后关闭的交互。
 * @throws {never} 失败在目标行或刷新提示内展示。
 */
function ConflictSession(props: SessionProps): JSX.Element {
  const { t } = useTranslation();
  const { conflicts } = props;
  const batch = useConflictBatch(props);
  const [previewId, setPreview] = useState(conflicts[0].platformId);

  const available = conflicts.filter(
    (item) => batch.progress.get(item.platformId)?.status !== RESOLVED,
  );
  const preview =
    available.find((item) => item.platformId === previewId) ??
    available[0] ??
    conflicts[0];
  let subtitle: string | undefined;
  if (conflicts.length > 1) {
    subtitle = t("skill.sameNameConflict.subtitle");
  }

  const selection = {
    conflicts,
    batch,
    available,
    preview,
  };

  return (
    <Modal
      isOpen
      onClose={batch.close}
      title={t("skill.sameNameConflict.title")}
      subtitle={subtitle}
      size="lg"
      closeOnEscape={!batch.busy}
      closeOnBackdrop={!batch.busy}
      showCloseButton={!batch.busy}
    >
      <div
        data-testid="skill-same-name-conflict-dialog"
        className={styles.body}
      >
        <TargetList {...selection} setPreview={setPreview} />
        {available.length > 0 && <Comparison {...selection} />}
        {batch.refreshError && (
          <div role="alert" className={styles.errorBanner}>
            {batch.refreshError}
          </div>
        )}
        <BatchActions {...selection} />
      </div>
    </Modal>
  );
}
