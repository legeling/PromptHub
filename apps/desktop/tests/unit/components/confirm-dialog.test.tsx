import { createTestI18n } from "../../helpers/i18n";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { ConfirmDialog } from "../../../src/renderer/components/ui/ConfirmDialog";

describe("ConfirmDialog", () => {
  beforeEach(async () => { await createTestI18n("en"); });
  it("includes message controls in the focus cycle without treating Enter as consent", () => {
    const onConfirm = vi.fn();
    render(<ConfirmDialog isOpen onClose={vi.fn()} onConfirm={onConfirm}
      message={<label><input type="checkbox" />Remove installed copies</label>} />);
    const option = screen.getByRole("checkbox");
    const confirm = screen.getByRole("button", { name: "Confirm" });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(option).toHaveFocus();
    fireEvent.keyDown(option, { key: "Enter" });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.keyDown(option, { key: "Tab", shiftKey: true });
    expect(confirm).toHaveFocus();
  });

  it("keeps keyboard focus inside and Enter respects the focused cancel action", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(<ConfirmDialog isOpen message="Delete?" onClose={onClose} onConfirm={onConfirm} />);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Confirm" });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(confirm).toHaveFocus();
    cancel.focus();
    fireEvent.keyDown(cancel, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("blocks backdrop dismissal while an operation is running", () => {
    const onClose = vi.fn();
    render(<ConfirmDialog isOpen isLoading message="Deleting" onClose={onClose} onConfirm={vi.fn()} />);
    fireEvent.click(screen.getByTestId("confirm-dialog-backdrop"));
    expect(onClose).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not render when closed", () => {
    render(
      <ConfirmDialog
        isOpen={false}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Delete?"
      />,
    );
    expect(screen.queryByText("Delete?")).not.toBeInTheDocument();
  });

  it("does not attach global key handlers while closed", () => {
    const addListenerSpy = vi.spyOn(document, "addEventListener");

    render(
      <ConfirmDialog
        isOpen={false}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Delete?"
      />,
    );

    expect(addListenerSpy).not.toHaveBeenCalledWith(
      "keydown",
      expect.any(Function),
    );
  });

  it("renders message, title, and custom button labels", () => {
    render(
      <ConfirmDialog
        isOpen
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        title="Heads up"
        message="Delete this prompt?"
        confirmText="Delete"
        cancelText="Keep"
      />,
    );
    const dialog = screen.getByRole("alertdialog", { name: "Heads up" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription("Delete this prompt?");
    expect(screen.getByText("Heads up")).toBeInTheDocument();
    expect(screen.getByText("Delete this prompt?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toHaveAttribute(
      "type",
      "button",
    );
    expect(screen.getByRole("button", { name: "Keep" })).toHaveAttribute(
      "type",
      "button",
    );
  });

  it("uses the confirm action as the accessible name when no title is provided", () => {
    render(
      <ConfirmDialog
        isOpen
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Remove this source?"
        confirmText="Remove"
      />,
    );

    expect(
      screen.getByRole("alertdialog", { name: "Remove" }),
    ).toHaveAccessibleDescription("Remove this source?");
  });

  it("fires onClose when cancel is clicked, onConfirm when confirm is clicked", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        isOpen
        onClose={onClose}
        onConfirm={onConfirm}
        message="Are you sure?"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("keeps the pointer backdrop presentational while preserving click close", () => {
    const onClose = vi.fn();
    render(
      <ConfirmDialog
        isOpen
        onClose={onClose}
        onConfirm={vi.fn()}
        message="Are you sure?"
      />,
    );

    const backdrop = screen.getByTestId("confirm-dialog-backdrop");
    expect(backdrop).toHaveAttribute("role", "presentation");
    expect(backdrop).toHaveAttribute("aria-hidden", "true");

    fireEvent.click(backdrop);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Enter triggers confirm, Escape triggers cancel", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        isOpen
        onClose={onClose}
        onConfirm={onConfirm}
        message="Confirm?"
      />,
    );
    fireEvent.keyDown(document, { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("focuses cancel button on open to prevent accidental confirm", () => {
    vi.useFakeTimers();
    render(
      <ConfirmDialog
        isOpen
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Delete forever?"
      />,
    );
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });

  it("restores focus to the trigger when closed", () => {
    vi.useFakeTimers();
    const renderDialog = (isOpen: boolean) => (
      <>
        <button type="button">Open confirm</button>
        <ConfirmDialog
          isOpen={isOpen}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          message="Delete forever?"
        />
      </>
    );
    const { rerender } = render(renderDialog(false));
    const trigger = screen.getByRole("button", { name: "Open confirm" });
    trigger.focus();

    rerender(renderDialog(true));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );

    rerender(renderDialog(false));

    expect(document.activeElement).toBe(trigger);
  });

  it("clears the delayed focus timer on unmount", () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <ConfirmDialog
        isOpen
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Delete forever?"
      />,
    );
    expect(vi.getTimerCount()).toBe(1);

    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("disables both buttons while loading and ignores their clicks", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        isOpen
        onClose={onClose}
        onConfirm={onConfirm}
        message="Working"
        isLoading
      />,
    );
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Confirm" });
    expect(cancel).toBeDisabled();
    expect(confirm).toBeDisabled();
    expect(confirm.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(cancel);
    fireEvent.click(confirm);
    expect(onClose).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("ignores Enter and Escape while loading", () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        isOpen
        onClose={onClose}
        onConfirm={onConfirm}
        message="Working"
        isLoading
      />,
    );

    fireEvent.keyDown(document, { key: "Enter" });
    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("uses red styling for destructive variant", () => {
    render(
      <ConfirmDialog
        isOpen
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Delete"
        variant="destructive"
      />,
    );
    const confirm = screen.getByRole("button", { name: "Confirm" });
    expect(confirm.className).toContain("bg-red-600");
    expect(document.body.querySelector(".lucide-triangle-alert")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });

  it("supports configurable dialog widths while keeping sm as default", () => {
    const { rerender } = render(
      <ConfirmDialog
        isOpen
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Default width"
      />,
    );

    expect(screen.getByRole("alertdialog").className).toContain("max-w-sm");

    rerender(
      <ConfirmDialog
        isOpen
        size="md"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Medium width"
      />,
    );

    expect(screen.getByRole("alertdialog").className).toContain("max-w-md");

    rerender(
      <ConfirmDialog
        isOpen
        size="lg"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Large width"
      />,
    );

    expect(screen.getByRole("alertdialog").className).toContain("max-w-lg");
  });

  it("uses adaptive wrapping button layout for long action labels", () => {
    render(
      <ConfirmDialog
        isOpen
        size="lg"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        message="Import backup"
        cancelText="Cancel"
        confirmText="Back up current data and import"
      />,
    );

    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", {
      name: "Back up current data and import",
    });
    const actionBar = cancel.parentElement;

    expect(actionBar).not.toBeNull();
    expect(actionBar?.className).toContain("flex-wrap");
    expect(cancel.className).toContain("grow");
    expect(cancel.className).toContain("min-h-10");
    expect(cancel.className).toContain("whitespace-nowrap");
    expect(cancel.className).not.toContain("flex-1");
    expect(confirm.className).toContain("grow");
    expect(confirm.className).toContain("min-h-10");
    expect(confirm.className).toContain("min-w-0");
    expect(confirm.className).toContain("max-w-full");
    expect(confirm.className).toContain("break-words");
    expect(confirm.className).not.toContain("flex-1");
  });
});
