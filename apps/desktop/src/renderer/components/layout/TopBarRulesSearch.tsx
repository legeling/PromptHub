import { SearchInput } from "../ui/SearchInput";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { matchesRuleSearchQuery } from "../../services/rule-platform-order";
import { useRulesStore } from "../../stores/rules.store";

interface TopBarRulesSearchProps {
  searchInputRef: RefObject<HTMLInputElement>;
}

export function TopBarRulesSearch({ searchInputRef }: TopBarRulesSearchProps) {
  const { t } = useTranslation();
  const rulesSearchQuery = useRulesStore((state) => state.searchQuery);
  const setRulesSearchQuery = useRulesStore((state) => state.setSearchQuery);
  const ruleFiles = useRulesStore((state) => state.files);
  const selectRule = useRulesStore((state) => state.selectRule);
  const [currentResultIndex, setCurrentResultIndex] = useState(0);

  const ruleSearchResults = useMemo(() => {
    if (rulesSearchQuery.trim().length === 0) {
      return ruleFiles;
    }

    return ruleFiles.filter((file) =>
      matchesRuleSearchQuery(file, rulesSearchQuery),
    );
  }, [ruleFiles, rulesSearchQuery]);

  const searchResultCount = ruleSearchResults.length;

  const navigateResult = useCallback(
    (direction: "prev" | "next") => {
      if (searchResultCount === 0) return;

      const newIndex =
        direction === "next"
          ? (currentResultIndex + 1) % searchResultCount
          : (currentResultIndex - 1 + searchResultCount) % searchResultCount;
      setCurrentResultIndex(newIndex);

      const rule = ruleSearchResults[newIndex];
      if (rule) {
        void selectRule(rule.id);
      }
    },
    [currentResultIndex, ruleSearchResults, searchResultCount, selectRule],
  );

  useEffect(() => {
    setCurrentResultIndex(0);
    const firstRule = ruleSearchResults[0];
    if (firstRule) {
      void selectRule(firstRule.id);
    }
  }, [ruleSearchResults, rulesSearchQuery, selectRule]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab" && rulesSearchQuery && searchResultCount > 0) {
      event.preventDefault();
      navigateResult(event.shiftKey ? "prev" : "next");
      return;
    }

    if (event.key === "Escape") {
      setRulesSearchQuery("");
      searchInputRef.current?.blur();
      return;
    }

    if (event.key === "Enter" && searchResultCount > 0) {
      event.preventDefault();
      const rule = ruleSearchResults[currentResultIndex];
      if (rule) {
        void selectRule(rule.id);
      }
      searchInputRef.current?.blur();
    }
  };

  return (
    <SearchInput
      ref={searchInputRef}
      variant="toolbar"
      type="text"
      aria-label={t("rules.searchPlaceholder", "Search rule files...")}
      placeholder={t("rules.searchPlaceholder", "Search rule files...")}
      value={rulesSearchQuery}
      onChange={(event) => setRulesSearchQuery(event.target.value)}
      onKeyDown={handleKeyDown}
      readOnly={false}
      onClear={() => setRulesSearchQuery("")}
      clearLabel={t("header.clearSearch", "清除搜索")}
      clearButtonClassName="p-1 hover:bg-accent/60"
      inputClassName="pr-32"
      rightSlot={
        rulesSearchQuery && (
          <>
            <span className="text-xs text-muted-foreground tabular-nums px-1">
              {searchResultCount > 0
                ? `${currentResultIndex + 1}/${searchResultCount}`
                : t("header.noResults", "No results")}
            </span>

            {searchResultCount > 1 && (
              <>
                <button
                  type="button"
                  onClick={() => navigateResult("prev")}
                  className="p-1 rounded hover:bg-accent/60 transition-colors"
                  aria-label={t("header.prevResult", "上一个 (Shift+Tab)")}
                  title={t("header.prevResult", "上一个 (Shift+Tab)")}
                >
                  <ChevronUpIcon
                    aria-hidden="true"
                    className="w-3.5 h-3.5 text-muted-foreground"
                  />
                </button>
                <button
                  type="button"
                  onClick={() => navigateResult("next")}
                  className="p-1 rounded hover:bg-accent/60 transition-colors"
                  aria-label={t("header.nextResult", "下一个 (Tab)")}
                  title={t("header.nextResult", "下一个 (Tab)")}
                >
                  <ChevronDownIcon
                    aria-hidden="true"
                    className="w-3.5 h-3.5 text-muted-foreground"
                  />
                </button>
              </>
            )}
          </>
        )
      }
    />
  );
}
