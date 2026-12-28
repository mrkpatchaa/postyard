import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TemplateVarsBar } from "@/components/ComposeTemplates";
import type { EmailTemplate } from "@/lib/api";

function open(bodyHtml: string, name: string | null = null) {
  const onApply = vi.fn();
  const template = { id: "t1", name: "Welcome", subject: "Hello", bodyHtml };
  render(
    <TemplateVarsBar
      template={template as EmailTemplate}
      recipient={{ email: "buyer@example.com", name }}
      onApply={onApply}
      onCancel={() => {}}
    />,
  );
  return {
    onApply,
    press: () =>
      fireEvent.click(screen.getByRole("button", { name: "Use template" })),
  };
}

describe("TemplateVarsBar", () => {
  it("names the empty fields once before it leaves them out", () => {
    const { onApply, press } = open("<p>Hi {{name}}, about {{plan}}</p>");
    fireEvent.change(screen.getByLabelText("{{plan}}"), {
      target: { value: "Pro" },
    });
    press();
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(
      "These fields are empty: name. Fill them in, or press Use template again to leave them out.",
    );
    press();
    expect(onApply).toHaveBeenCalledWith({
      subject: "Hello",
      bodyHtml: "<p>Hi , about Pro</p>",
    });
  });

  it("asks nothing when every field is filled", () => {
    const { onApply, press } = open("<p>Hi {{name}}</p>", "Ada");
    press();
    expect(onApply).toHaveBeenCalledTimes(1);
  });
});
