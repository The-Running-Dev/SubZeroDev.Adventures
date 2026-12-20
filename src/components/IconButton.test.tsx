import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IconButton } from "./IconButton";

describe("IconButton", () => {
  it("is an enabled, named button by default", () => {
    render(<IconButton icon="check" label="Approve" />);
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-busy");
    expect(button.querySelector("svg")).not.toBeNull();
  });

  it("shows a spinner and disables itself while busy, keeping its name", () => {
    render(<IconButton icon="check" label="Approve" busy />);
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button.querySelector(".icon-button-spinner")).not.toBeNull();
    expect(button.querySelector("svg")).toBeNull();
  });

  it("stays disabled when asked to, without a spinner", () => {
    render(<IconButton icon="check" label="Approve" disabled />);
    const button = screen.getByRole("button", { name: "Approve" });
    expect(button).toBeDisabled();
    expect(button.querySelector(".icon-button-spinner")).toBeNull();
  });
});
