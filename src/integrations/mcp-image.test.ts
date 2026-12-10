import { describe, expect, it } from "bun:test";
import { DEFAULT_MCP_ATLASSIAN_IMAGE, describeMcpImage } from "./mcp-image.ts";

describe("describeMcpImage", () => {
	it("accepts the tested default", () => {
		expect(describeMcpImage()).toEqual({
			image: DEFAULT_MCP_ATLASSIAN_IMAGE,
			isDefault: true,
		});
		expect(describeMcpImage(` ${DEFAULT_MCP_ATLASSIAN_IMAGE} `).isDefault).toBe(
			true,
		);
	});

	it("warns about another tag, and about an unpinned one", () => {
		const latest = describeMcpImage("ghcr.io/sooperset/mcp-atlassian:0.23.1");
		expect(latest.isDefault).toBe(false);
		expect(latest.warning).toContain("not the tested default");
		expect(latest.warning).toContain("not pinned by digest");

		const pinned = describeMcpImage(
			"ghcr.io/sooperset/mcp-atlassian:0.24.9@sha256:0123",
		);
		expect(pinned.isDefault).toBe(false);
		expect(pinned.warning).not.toContain("not pinned by digest");
	});
});
