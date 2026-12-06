import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import type { RegistrySkill } from "@prompthub/shared/types";
import { normalizeSkillStoreTrustLevel } from "../ui/MarketTrustBadge";
import {
  MarketUnreviewedBanner,
  MarketUnreviewedDisclosure,
} from "../ui/MarketUnreviewedBanner";
import { SkillStoreCard } from "./SkillStoreCard";
import { getRegistrySkillSelectionId } from "./skill-store-identifiers";

const STORE_GRID_GAP_PX = 12;
const STORE_GRID_ROW_HEIGHT_PX = 118;
const STORE_GRID_HEADER_HEIGHT_PX = 36;
const STORE_GRID_BANNER_HEIGHT_PX = 56;
const STORE_GRID_BOTTOM_GUTTER_PX = 24;
const STORE_CATALOG_VIRTUALIZE_THRESHOLD = 240;

type StoreCatalogRow =
  | {
      type: "section";
      key: string;
      label: string;
      count: number;
      tone: "installed" | "available" | "unreviewed";
    }
  | {
      type: "unreviewed-banner";
      key: string;
    }
  | {
      type: "skills";
      key: string;
      skills: RegistrySkill[];
      installed: boolean;
      startIndex: number;
    };

interface SkillStoreCatalogProps {
  availableLabel: string;
  batchMode: boolean;
  hasPotentialUpdate: (skill: RegistrySkill) => boolean;
  importedLabel: string;
  installed: RegistrySkill[];
  installingSourceIds: Record<string, true>;
  isSkillInstalled: (skill: RegistrySkill) => boolean;
  onOpenSkillDetail: (skill: RegistrySkill) => void;
  onQuickInstall: (skill: RegistrySkill, event: React.MouseEvent) => void;
  onSelectSkill: (sourceId: string) => void;
  onToggleBatchSelection: (skill: RegistrySkill) => void;
  onUnreviewedExpandedChange?: (expanded: boolean) => void;
  recommended: RegistrySkill[];
  scrollRef: React.RefObject<HTMLDivElement>;
  selectedSourceIds: Set<string>;
  storeLabel: string;
  storeTone: "official" | "community" | "git" | "local";
}

type CardGridProps = Omit<
  SkillStoreCatalogProps,
  "availableLabel" | "importedLabel" | "installed" | "recommended" | "scrollRef"
> & { installed: boolean; skills: RegistrySkill[]; startIndex: number };

function getStoreGridColumns(width: number): number {
  if (width >= 1200) return 4;
  if (width >= 760) return 3;
  if (width >= 640) return 2;
  return 1;
}

/**
 * 将商店推荐 Skill 按信任级别拆分为受信推荐与社区未审，避免未审项与官方精选混排。
 *
 * @param {RegistrySkill[]} skills 待分区的 Skill 列表
 * @param {SkillStoreCatalogProps["storeTone"]} storeTone 当前商店来源色调
 * @returns {{ trusted: RegistrySkill[]; unreviewed: RegistrySkill[] }} 分区后的两组 Skill
 * @throws {Error} 本函数不主动抛出异常
 */
function partitionRecommendedSkills(
  skills: RegistrySkill[],
  storeTone: SkillStoreCatalogProps["storeTone"],
): {
  trusted: RegistrySkill[];
  unreviewed: RegistrySkill[];
} {
  const defaultTrust = normalizeSkillStoreTrustLevel(storeTone);
  if (defaultTrust === "unreviewed") {
    return {
      trusted: [],
      unreviewed: skills,
    };
  }

  return {
    trusted: skills,
    unreviewed: [],
  };
}

function appendStoreSectionRows(
  rows: StoreCatalogRow[],
  columns: number,
  key: string,
  label: string,
  skills: RegistrySkill[],
  installed: boolean,
  tone: "installed" | "available" | "unreviewed",
) {
  if (skills.length === 0) {
    return;
  }

  rows.push({
    type: "section",
    key: `${key}-header`,
    label,
    count: skills.length,
    tone,
  });

  if (tone === "unreviewed") {
    rows.push({
      type: "unreviewed-banner",
      key: `${key}-banner`,
    });
  }

  for (let index = 0; index < skills.length; index += columns) {
    const rowSkills = skills.slice(index, index + columns);
    rows.push({
      type: "skills",
      key: `${key}-${index}-${rowSkills.map(getRegistrySkillSelectionId).join("|")}`,
      skills: rowSkills,
      installed,
      startIndex: index,
    });
  }
}

function buildStoreCatalogRows(
  props: SkillStoreCatalogProps,
  columns: number,
  unreviewedLabel: string,
  showUnreviewed: boolean,
) {
  const rows: StoreCatalogRow[] = [];
  const partitioned = partitionRecommendedSkills(
    props.recommended,
    props.storeTone,
  );
  appendStoreSectionRows(
    rows,
    columns,
    "installed",
    props.importedLabel,
    props.installed,
    true,
    "installed",
  );
  appendStoreSectionRows(
    rows,
    columns,
    "available",
    props.availableLabel,
    partitioned.trusted,
    false,
    "available",
  );
  if (showUnreviewed) {
    appendStoreSectionRows(
      rows,
      columns,
      "unreviewed",
      unreviewedLabel,
      partitioned.unreviewed,
      false,
      "unreviewed",
    );
  }
  return rows;
}

function SkillStoreCardGrid({
  installed,
  skills,
  startIndex,
  ...props
}: CardGridProps) {
  return skills.map((skill, itemIndex) => (
    <SkillStoreCard
      key={getRegistrySkillSelectionId(skill)}
      skill={skill}
      isInstalled={installed || props.isSkillInstalled(skill)}
      hasUpdate={installed ? props.hasPotentialUpdate(skill) : undefined}
      index={startIndex + itemIndex}
      batchMode={props.batchMode}
      isSelected={props.selectedSourceIds.has(
        getRegistrySkillSelectionId(skill),
      )}
      storeLabel={props.storeLabel}
      storeTone={props.storeTone}
      installingSourceIds={props.installingSourceIds}
      onOpenDetail={props.onOpenSkillDetail}
      onQuickInstall={installed ? undefined : props.onQuickInstall}
      onClick={() =>
        props.batchMode
          ? props.onToggleBatchSelection(skill)
          : props.onSelectSkill(getRegistrySkillSelectionId(skill))
      }
    />
  ));
}

function StaticCatalogSection({
  installed,
  label,
  skills,
  showUnreviewedBanner = false,
  sectionTestId,
  ...props
}: CardGridProps & {
  label: string;
  showUnreviewedBanner?: boolean;
  sectionTestId?: string;
}) {
  if (skills.length === 0) {
    return null;
  }

  let badgeClass = "bg-primary/10 text-primary";
  if (installed) {
    badgeClass = "bg-green-500/10 text-green-500";
  } else if (showUnreviewedBanner) {
    badgeClass = "bg-muted text-muted-foreground";
  }

  return (
    <section data-testid={sectionTestId}>
      <div className="mb-4 flex items-center gap-2">
        <h3 className="text-sm font-bold uppercase tracking-wider text-foreground">
          {label}
        </h3>
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>
          {skills.length}
        </span>
      </div>
      {showUnreviewedBanner && (
        <MarketUnreviewedBanner
          className="mb-4"
          testId="skill-store-unreviewed-banner"
        />
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        <SkillStoreCardGrid
          {...props}
          installed={installed}
          skills={skills}
          startIndex={0}
        />
      </div>
    </section>
  );
}

function StaticSkillStoreCatalog(
  props: SkillStoreCatalogProps & {
    unreviewedLabel: string;
    showUnreviewed: boolean;
    onToggleUnreviewed: () => void;
  },
) {
  const partitioned = partitionRecommendedSkills(
    props.recommended,
    props.storeTone,
  );

  return (
    <div className="space-y-8">
      <StaticCatalogSection
        {...props}
        installed={true}
        label={props.importedLabel}
        skills={props.installed}
        startIndex={0}
      />
      <StaticCatalogSection
        {...props}
        installed={false}
        label={props.availableLabel}
        skills={partitioned.trusted}
        startIndex={0}
      />
      {partitioned.unreviewed.length > 0 && (
        <section
          className="space-y-3"
          data-testid="skill-store-unreviewed-section"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold uppercase tracking-wider text-foreground">
                {props.unreviewedLabel}
              </h3>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-bold text-muted-foreground">
                {partitioned.unreviewed.length}
              </span>
            </div>
            <MarketUnreviewedDisclosure
              count={partitioned.unreviewed.length}
              expanded={props.showUnreviewed}
              onToggle={props.onToggleUnreviewed}
              testId="skill-store-unreviewed-toggle"
            />
          </div>
          {props.showUnreviewed && (
            <>
              <MarketUnreviewedBanner testId="skill-store-unreviewed-banner" />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                <SkillStoreCardGrid
                  {...props}
                  installed={false}
                  skills={partitioned.unreviewed}
                  startIndex={0}
                />
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}

function useCatalogMeasurements(
  scrollRef: React.RefObject<HTMLDivElement>,
  catalogRef: React.RefObject<HTMLDivElement>,
) {
  const [measurements, setMeasurements] = useState({ width: 0, margin: 0 });
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const update = () =>
      setMeasurements({
        width: Math.max(0, node.clientWidth || window.innerWidth || 1024),
        margin: catalogRef.current?.offsetTop ?? 0,
      });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [catalogRef, scrollRef]);
  return measurements;
}

function VirtualSectionHeader({
  row,
}: {
  row: Extract<StoreCatalogRow, { type: "section" }>;
}) {
  let badgeClass = "bg-primary/10 text-primary";
  if (row.tone === "installed") {
    badgeClass = "bg-green-500/10 text-green-500";
  } else if (row.tone === "unreviewed") {
    badgeClass = "bg-muted text-muted-foreground";
  }

  return (
    <div className="flex items-center gap-2">
      <h3 className="text-sm font-bold uppercase tracking-wider text-foreground">
        {row.label}
      </h3>
      <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}>
        {row.count}
      </span>
    </div>
  );
}

function VirtualCatalogRow({
  columns,
  row,
  virtualRow,
  ...props
}: CardGridProps & {
  columns: number;
  measureElement: (node: Element | null) => void;
  row: StoreCatalogRow;
  scrollMargin: number;
  virtualRow: VirtualItem;
}) {
  let rowBody: JSX.Element;
  if (row.type === "section") {
    rowBody = <VirtualSectionHeader row={row} />;
  } else if (row.type === "unreviewed-banner") {
    rowBody = (
      <div className="pb-3">
        <MarketUnreviewedBanner testId="skill-store-unreviewed-banner" />
      </div>
    );
  } else {
    rowBody = (
      <div
        className="grid"
        style={{
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          gap: `${STORE_GRID_GAP_PX}px`,
        }}
      >
        <SkillStoreCardGrid
          {...props}
          installed={row.installed}
          skills={row.skills}
          startIndex={row.startIndex}
        />
      </div>
    );
  }

  return (
    <div
      data-index={virtualRow.index}
      data-testid="skill-store-virtual-row"
      ref={props.measureElement}
      className="absolute left-0 right-0"
      style={{
        top: 0,
        transform: `translateY(${virtualRow.start - props.scrollMargin}px)`,
      }}
    >
      {rowBody}
    </div>
  );
}

interface VirtualCatalogProps extends SkillStoreCatalogProps {
  catalogRef: React.RefObject<HTMLDivElement>;
  columns: number;
  rows: StoreCatalogRow[];
  scrollMargin: number;
}

function VirtualizedSkillStoreCatalog(props: VirtualCatalogProps) {
  const rowVirtualizer = useVirtualizer({
    count: props.rows.length,
    getScrollElement: () => props.scrollRef.current,
    scrollMargin: props.scrollMargin,
    estimateSize: (index) => {
      const targetRow = props.rows[index];
      if (targetRow?.type === "section") {
        return STORE_GRID_HEADER_HEIGHT_PX;
      }
      if (targetRow?.type === "unreviewed-banner") {
        return STORE_GRID_BANNER_HEIGHT_PX;
      }
      return STORE_GRID_ROW_HEIGHT_PX + STORE_GRID_GAP_PX;
    },
    overscan: 5,
    getItemKey: (index) => props.rows[index]?.key ?? `store-row-${index}`,
  });
  return (
    <div
      ref={props.catalogRef}
      className="relative w-full"
      data-testid="skill-store-virtual-catalog"
      style={{
        height: `${rowVirtualizer.getTotalSize() + STORE_GRID_BOTTOM_GUTTER_PX}px`,
      }}
    >
      {rowVirtualizer.getVirtualItems().map((virtualRow) => {
        const row = props.rows[virtualRow.index];
        return row ? (
          <VirtualCatalogRow
            key={virtualRow.key}
            {...props}
            installed={false}
            measureElement={rowVirtualizer.measureElement}
            skills={[]}
            startIndex={0}
            row={row}
            virtualRow={virtualRow}
          />
        ) : null;
      })}
    </div>
  );
}

function SkillStoreCatalogView(props: SkillStoreCatalogProps) {
  const { t } = useTranslation();
  const catalogRef = useRef<HTMLDivElement | null>(null);
  const [showUnreviewed, setShowUnreviewed] = useState(false);
  const { width, margin } = useCatalogMeasurements(props.scrollRef, catalogRef);
  const columns = useMemo(() => getStoreGridColumns(width || 1024), [width]);
  const unreviewedLabel = t("marketTrust.unreviewedSectionTitle", {
    defaultValue: "Community Unreviewed",
  });
  const partitioned = useMemo(
    () => partitionRecommendedSkills(props.recommended, props.storeTone),
    [props.recommended, props.storeTone],
  );

  useEffect(() => {
    setShowUnreviewed(false);
  }, [props.storeLabel, props.storeTone]);

  useEffect(() => {
    props.onUnreviewedExpandedChange?.(showUnreviewed);
  }, [props.onUnreviewedExpandedChange, showUnreviewed]);

  const handleToggleUnreviewed = () => {
    setShowUnreviewed((previous) => !previous);
  };

  const rows = useMemo(
    () => buildStoreCatalogRows(props, columns, unreviewedLabel, showUnreviewed),
    [
      columns,
      props.availableLabel,
      props.importedLabel,
      props.installed,
      props.recommended,
      props.storeTone,
      showUnreviewed,
      unreviewedLabel,
    ],
  );
  if (
    props.installed.length + props.recommended.length <=
    STORE_CATALOG_VIRTUALIZE_THRESHOLD
  ) {
    return (
      <StaticSkillStoreCatalog
        {...props}
        unreviewedLabel={unreviewedLabel}
        showUnreviewed={showUnreviewed}
        onToggleUnreviewed={handleToggleUnreviewed}
      />
    );
  }
  return (
    <div className="space-y-6">
      <VirtualizedSkillStoreCatalog
        {...props}
        catalogRef={catalogRef}
        columns={columns}
        rows={rows}
        scrollMargin={margin}
      />
      {partitioned.unreviewed.length > 0 && (
        <div data-testid="skill-store-unreviewed-section">
          <MarketUnreviewedDisclosure
            count={partitioned.unreviewed.length}
            expanded={showUnreviewed}
            onToggle={handleToggleUnreviewed}
            testId="skill-store-unreviewed-toggle"
          />
        </div>
      )}
    </div>
  );
}

export const SkillStoreCatalog = memo(SkillStoreCatalogView);
