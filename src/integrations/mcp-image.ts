/** MCP Atlassian release the plugin is tested against */
export const TESTED_MCP_ATLASSIAN_VERSION = "0.24.10";

/**
 * Docker image every command starts by default: the tested release, pinned by
 * digest so the version in use no longer depends on each machine's Docker
 * cache. Override it with `mcp.dockerImage` in .backlog-jira/config.json.
 */
export const DEFAULT_MCP_ATLASSIAN_IMAGE = `ghcr.io/sooperset/mcp-atlassian:${TESTED_MCP_ATLASSIAN_VERSION}@sha256:e8e3f1be949fca69f41727fda254fe6ec62ff0793987b0a31af93be00a255e23`;

export interface McpImageReport {
	/** Image the plugin starts */
	image: string;
	/** Whether it is the tested, digest-pinned default */
	isDefault: boolean;
	/** Why the image is not the tested default, when it is not */
	warning?: string;
}

/**
 * Describe the MCP Atlassian image in use, warning when it is not the tested
 * default (a different tag, an unpinned tag such as :latest, or another image)
 */
export function describeMcpImage(image?: string): McpImageReport {
	const used = image?.trim() || DEFAULT_MCP_ATLASSIAN_IMAGE;
	if (used === DEFAULT_MCP_ATLASSIAN_IMAGE) {
		return { image: used, isDefault: true };
	}
	const pinned = used.includes("@sha256:");
	return {
		image: used,
		isDefault: false,
		warning: `not the tested default (MCP Atlassian ${TESTED_MCP_ATLASSIAN_VERSION}, ${DEFAULT_MCP_ATLASSIAN_IMAGE})${pinned ? "" : "; the image is not pinned by digest, so the version that runs depends on the Docker cache"}`,
	};
}
