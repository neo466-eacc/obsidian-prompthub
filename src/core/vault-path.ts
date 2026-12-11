/** Validate paths before handing them to a vault adapter, on every host OS. */
export function vaultRelativePath(input: string): string {
	const value = input.trim();
	if (!value || /^(?:[A-Za-z]:|[\\/])/.test(value)) throw new Error('拒绝仓库外的笔记路径：必须为仓库内相对路径');
	const segments = value.replace(/\\/g, '/').split('/').filter(Boolean);
	if (!segments.length || segments.some((part) => part === '.' || part === '..' ||
		/[<>:"|?*]/.test(part) || Array.from(part).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || /[. ]$/.test(part) || isReservedName(part))) {
		throw new Error('输出路径包含不安全或不兼容的目录名');
	}
	return segments.join('/');
}

export function isReservedName(name: string): boolean {
	return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}
