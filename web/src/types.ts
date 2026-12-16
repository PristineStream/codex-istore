export type Access = 'read' | 'write';
export type Payload = Record<string, unknown>;
export interface Thread { id: string; title: string; updatedAt?: number; snippet?: string }
export interface Message { role: 'agent' | 'user'; text: string; images?: number }
export interface Trace { kind: string; title?: string; status: string }
export interface Turn { id: string; state?: string; items: Message[]; trace?: Trace[] }
export interface Task extends Turn {
	task: string; thread: string; activity: string; mode?: Access; waitingForInput?: boolean; steerable?: boolean;
	error?: string; submission?: string; inputRequest?: { token: string; questions: unknown[] }
}
export type RunningTask = Pick<Task,'task' | 'thread' | 'state' | 'waitingForInput' | 'submission' | 'activity'> &
    { mode?: Access; startedAt?: number };
export interface Snapshot {
	hostMode?: boolean;
	tasks?: RunningTask[]; maxTasks?: number;
	project: string; threads: Thread[]; turns: Turn[]; current?: Task; auth: {state: string};
	volume?: string; canWrite?: boolean; historyCursor?: string; historyState?: string;
	tokenUsage?: { last?: {totalTokens: number}; total?: {totalTokens: number}; modelContextWindow?: number };
	models: { id: string; name: string; effort: string; efforts: string[]; default: boolean; image: boolean }[];
	serverState: string; error?: string; revision?: string
}
export interface WorkspaceView {
	hostMode: boolean;
	state: Snapshot; mode: Access; thread: string; draft: string; model: string; effort: string;
	panelMode: string; root: HTMLElement; panel: HTMLElement; workspace: HTMLElement; composer: HTMLElement;
	prompt: HTMLTextAreaElement; transcript: HTMLElement; feedback: HTMLElement; branchButton: HTMLButtonElement;
	offline: boolean; actionPending: boolean;
	showPanel(mode: string, title: string, content: Node[] | Node): void;
	closePanel(force?: boolean): boolean; chooseThread(id: string, navigating?: boolean): void;
	insertFile(path: string): void; insertComment(text: string): void;
	icon(name: string): SVGSVGElement; active(): boolean; refresh(): Promise<void>;
	toolsCall(command: string, payload?: Payload, expected?: string): Promise<any>;
	automationCall(command: string, payload?: Payload, expected?: string): Promise<any>;
	desktopCall(command: string, payload?: Payload, expected?: string): Promise<any>;
	// The view owns ephemeral controls which only exist while signed in.
	[key: string]: any;
}
