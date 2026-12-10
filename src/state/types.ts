export interface Mapping {
	backlogId: string;
	jiraKey: string;
	createdAt: string;
	updatedAt: string;
}

export interface Snapshot {
	backlogId: string;
	side: "backlog" | "jira";
	hash: string;
	payload: string;
	updatedAt: string;
	/**
	 * The Jira reader in use when the snapshot was written (JIRA_READER).
	 * Absent from snapshots written before 0.4.1, which are read as written
	 * by an older reader. Optional, so older plugin versions, which read only
	 * hash and payload, still read snapshots that carry it.
	 */
	reader?: string;
}

export interface SyncState {
	backlogId: string;
	lastSyncAt: string | null;
	conflictState: string | null;
	strategy: string | null;
}

export interface OpLog {
	id: number;
	ts: string;
	op: string;
	backlogId: string | null;
	jiraKey: string | null;
	outcome: string;
	details: string | null;
}
