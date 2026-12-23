import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SearchInput } from "../../../src/renderer/components/ui/SearchInput";

describe("SearchInput", () => {
  it("renders default focus-within frame with data-focus-ring none and preserves native search clear when onClear is absent", () => {
    const inputRef = createRef<HTMLInputElement>();
    const onChange = vi.fn();

    render(
      <SearchInput
        ref={inputRef}
        type="search"
        value=""
        onChange={onChange}
        placeholder="Search items"
        aria-label="Search items"
      />,
    );

    const input = screen.getByRole("searchbox", { name: "Search items" });
    expect(inputRef.current).toBe(input);
    expect(input).toHaveAttribute("data-focus-ring", "none");
    expect(input).not.toHaveAttribute("data-custom-search-clear");
    expect(input.className).toContain("focus-visible:ring-0");
    expect(input.className).not.toContain(
      "[&::-webkit-search-cancel-button]:appearance-none",
    );
    expect(input.parentElement?.className).toContain("focus-within:ring-2");
    expect(input.parentElement?.className).toContain(
      "focus-within:border-primary/50",
    );

    fireEvent.change(input, { target: { value: "prompt" } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("allows disabling primary accent focus border while keeping soft focus-within ring", () => {
    render(
      <SearchInput
        accentFocusBorder={false}
        containerTestId="neutral-search"
        value=""
        onChange={vi.fn()}
        aria-label="Neutral border search"
      />,
    );

    const container = screen.getByTestId("neutral-search");
    expect(container.className).toContain("focus-within:ring-2");
    expect(container.className).not.toContain("focus-within:border-primary");
  });

  it("shows a single custom clear button and hides native webkit clear icon when onClear is provided", () => {
    const onClear = vi.fn();
    const { rerender } = render(
      <SearchInput
        type="search"
        value=""
        onChange={vi.fn()}
        onClear={onClear}
        clearLabel="Clear search"
        aria-label="Filter"
      />,
    );

    const input = screen.getByRole("searchbox", { name: "Filter" });
    expect(input).toHaveAttribute("data-custom-search-clear", "true");
    expect(input.className).toContain(
      "[&::-webkit-search-cancel-button]:appearance-none",
    );
    expect(
      screen.queryByRole("button", { name: "Clear search" }),
    ).not.toBeInTheDocument();

    rerender(
      <SearchInput
        type="search"
        value="hello"
        onChange={vi.fn()}
        onClear={onClear}
        clearLabel="Clear search"
        aria-label="Filter"
      />,
    );

    const clearButtons = screen.getAllByRole("button", {
      name: "Clear search",
    });
    expect(clearButtons).toHaveLength(1);
    fireEvent.click(clearButtons[0]);
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("refocuses input when clicking magnifying icon or blank container area after blur without triggering clear button", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    const onRightAction = vi.fn();

    render(
      <div>
        <button type="button">Outside</button>
        <SearchInput
          containerTestId="focusable-search"
          value="abc"
          onChange={vi.fn()}
          onClear={onClear}
          clearLabel="Clear search"
          aria-label="Focusable search"
          rightSlot={
            <button type="button" onClick={onRightAction}>
              Next
            </button>
          }
        />
      </div>,
    );

    const input = screen.getByRole("textbox", { name: "Focusable search" });
    const container = screen.getByTestId("focusable-search");
    const icon = container.querySelector("svg");
    const outsideButton = screen.getByRole("button", { name: "Outside" });

    await user.click(outsideButton);
    expect(input).not.toHaveFocus();

    expect(icon).not.toBeNull();
    await user.click(icon as SVGSVGElement);
    expect(input).toHaveFocus();
    expect(onClear).not.toHaveBeenCalled();
    expect(onRightAction).not.toHaveBeenCalled();

    await user.click(outsideButton);
    expect(input).not.toHaveFocus();

    await user.click(container);
    expect(input).toHaveFocus();
    expect(onClear).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(onRightAction).toHaveBeenCalledTimes(1);
    expect(onClear).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("wraps in a form when onSubmit is provided and renders rightSlot content", () => {
    const onSubmit = vi.fn((event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
    });

    render(
      <SearchInput
        containerTestId="search-form"
        onSubmit={onSubmit}
        value="query"
        onChange={vi.fn()}
        aria-label="Store search"
        rightSlot={<span data-testid="count-badge">3</span>}
      />,
    );

    const form = screen.getByTestId("search-form");
    expect(form.tagName).toBe("FORM");
    expect(screen.getByTestId("count-badge")).toHaveTextContent("3");

    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("supports toolbar variant with ToolbarSearchFrame, rightSlot, clear button, and anchored children", () => {
    const onClear = vi.fn();

    render(
      <SearchInput
        variant="toolbar"
        type="search"
        value="theme"
        onChange={vi.fn()}
        onClear={onClear}
        clearLabel="Clear toolbar"
        aria-label="Toolbar search"
        rightSlot={<span>1/2</span>}
      >
        <section aria-label="Dropdown results">Result item</section>
      </SearchInput>,
    );

    const input = screen.getByRole("searchbox", { name: "Toolbar search" });
    expect(input).toHaveAttribute("data-focus-ring", "none");
    expect(input).toHaveAttribute("data-custom-search-clear", "true");
    expect(input.className).toContain("focus-visible:ring-0");
    expect(input.parentElement?.className).toContain("focus-within:ring-2");
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Dropdown results" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear toolbar" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
