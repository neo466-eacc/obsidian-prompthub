/** Serialize every index-mutating operation, including rebuild and cleanup. */
export class OperationQueue {
	private tail: Promise<void> = Promise.resolve();
	private closed = false;

	run<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closed) return Promise.reject(new Error('插件正在卸载，不能开始新操作'));
		const result = this.tail.then(operation);
		this.tail = result.then(() => undefined, () => undefined);
		return result;
	}

	/** Reject new work, but settle everything accepted before disposing workers. */
	async close(): Promise<void> {
		this.closed = true;
		await this.tail;
	}
}
