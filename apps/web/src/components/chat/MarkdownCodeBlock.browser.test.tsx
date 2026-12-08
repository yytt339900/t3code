import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";

const setWordWrap = (wordWrap: boolean) =>
  act(() => persistClientSettingsPatch({ wordWrap }, async () => {}));

it("follows a changed word wrap default while mounted", async () => {
  await ensureClientSettingsHydrated();
  await setWordWrap(false);
  await using screen = await render(
    <MarkdownCodeBlock
      code="a long line"
      language="text"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>a long line</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  const block = () => screen.container.querySelector(".chat-markdown-codeblock");
  expect(block()?.getAttribute("data-wrap")).toBe("false");

  await setWordWrap(true);
  await expect.element(screen.getByRole("button", { name: "Disable line wrap" })).toBeVisible();
  expect(block()?.getAttribute("data-wrap")).toBe("true");
});

it("copies a fenced command without the fence's closing newline", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <MarkdownCodeBlock
      code={"sudo pacman -S patchelf\n"}
      language="bash"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>sudo pacman -S patchelf</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("sudo pacman -S patchelf"));
});

it("keeps the copy button pinned to the top of the scroll container when scrolling a long code block", async () => {
  await ensureClientSettingsHydrated();
  const longCode = Array.from({ length: 80 }, (_, index) => `const line${index} = ${index};`).join(
    "\n",
  );
  await using screen = await render(
    <div
      data-testid="scroll-host"
      style={{ height: "200px", overflowY: "auto", overflowX: "hidden" }}
    >
      <MarkdownCodeBlock
        code={longCode}
        language="ts"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
      >
        <pre>
          <code>{longCode}</code>
        </pre>
      </MarkdownCodeBlock>
    </div>,
    { router: false },
  );

  const host = screen.container.querySelector<HTMLElement>('[data-testid="scroll-host"]');
  const header = screen.container.querySelector<HTMLElement>(".chat-markdown-codeblock-header");
  expect(host).not.toBeNull();
  expect(header).not.toBeNull();

  host!.scrollTop = 300;
  await vi.waitFor(() => {
    const hostRect = host!.getBoundingClientRect();
    const headerRect = header!.getBoundingClientRect();
    expect(headerRect.top).toBeGreaterThanOrEqual(hostRect.top - 1);
    expect(headerRect.top).toBeLessThanOrEqual(hostRect.top + 8);
  });
  await expect.element(screen.getByRole("button", { name: "Copy code" })).toBeVisible();
});
