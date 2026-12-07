import type {
  PromptStoreTrustFilter,
  PromptStoreTypeFilter,
} from "./prompt-store-utils";

export interface PromptStoreFilterOption<T extends string> {
  value: T;
  labelKey: string;
  defaultLabel: string;
}

export const TYPE_FILTER_OPTIONS: readonly PromptStoreFilterOption<PromptStoreTypeFilter>[] =
  [
    {
      value: "all",
      labelKey: "promptStore.filterAllTypes",
      defaultLabel: "All",
    },
    {
      value: "text",
      labelKey: "promptStore.filterText",
      defaultLabel: "Text",
    },
    {
      value: "image",
      labelKey: "promptStore.filterImage",
      defaultLabel: "Image",
    },
    {
      value: "video",
      labelKey: "promptStore.filterVideo",
      defaultLabel: "Video",
    },
  ];

export const TRUST_FILTER_OPTIONS: readonly PromptStoreFilterOption<PromptStoreTrustFilter>[] =
  [
    {
      value: "all",
      labelKey: "promptStore.filterAllTrust",
      defaultLabel: "All sources",
    },
    {
      value: "curated",
      labelKey: "marketTrust.curated",
      defaultLabel: "Community Curated",
    },
    {
      value: "upstream",
      labelKey: "marketTrust.upstream",
      defaultLabel: "Upstream Registry",
    },
    {
      value: "unreviewed",
      labelKey: "marketTrust.unreviewed",
      defaultLabel: "Community Unreviewed",
    },
  ];
