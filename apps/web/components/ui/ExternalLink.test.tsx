import { render, screen } from "@testing-library/react";
import { ExternalLink, isHttpUrl } from "./ExternalLink";

describe("ExternalLink", () => {
  it.each(["https://example.com/a?b=1", "http://example.com"])("renders %s as a new-tab link", (href) => {
    render(<ExternalLink href={href}>Source</ExternalLink>);
    const link = screen.getByRole("link", { name: /Source/ });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
  });

  it.each(["javascript:alert(document.cookie)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "/relative/path", "//evil.example", "example.com", ""])(
    "audit remediation: renders %j as plain text, not a link",
    (href) => {
      const { container } = render(<ExternalLink href={href}>Source label</ExternalLink>);
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
      expect(container.querySelector("a")).toBeNull();
      expect(screen.getByText("Source label")).toBeInTheDocument();
    },
  );

  it("isHttpUrl accepts only absolute http(s) URLs", () => {
    expect(isHttpUrl("https://a.example")).toBe(true);
    expect(isHttpUrl("ftp://a.example")).toBe(false);
    expect(isHttpUrl("mailto:a@example.com")).toBe(false);
  });
});
