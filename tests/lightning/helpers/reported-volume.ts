/**
 * What the system says of the files under one directory, as a test sets it
 * (#2399). The stats change in the `fs` module the library reads through
 * `nodeFs()`, so the code under test runs whole.
 */
import fs from 'fs';
import sinon from 'sinon';

export interface IReportedFile {
	ino?: bigint;
	birthtimeNs?: bigint;
}

export interface IReportedVolume {
	/** The volume's own device number. */
	own: bigint;
	/**
	 * Every file reports device number `dev`, or without one its own. With
	 * `noBirthTime` its birth time is 0, or its change time, as Node gives it
	 * where the system call that knows the birth time is not to be had.
	 */
	mount(dev?: bigint, noBirthTime?: boolean | 'change time'): void;
	/** One file reports `fields`, or without them its own. */
	report(file: string, fields?: IReportedFile): void;
	restore(): void;
}

type Stats = fs.Stats | fs.BigIntStats | undefined;

export function reportedVolume(directory: string): IReportedVolume {
	const own = fs.statSync(directory, { bigint: true }).dev;
	const files = new Map<string, IReportedFile>();
	let device: bigint | undefined;
	let unborn: boolean | 'change time' = false;
	const stubs = (['lstatSync', 'statSync'] as const).map(
		(name): sinon.SinonStub => {
			const real = fs[name] as (...args: unknown[]) => Stats;
			const fake = (...args: unknown[]): Stats => {
				const stat = real.apply(fs, args);
				const file = String(args[0]);
				if (!stat || !file.startsWith(directory)) return stat;
				const fields = {
					...files.get(file),
					...(device !== undefined && { dev: device }),
					...(unborn && {
						birthtimeNs: unborn === true ? 0n : (stat as fs.BigIntStats).ctimeNs
					})
				};
				for (const [field, value] of Object.entries(fields))
					Object.assign(stat, {
						[field]: typeof stat.dev === 'bigint' ? value : Number(value)
					});
				return stat;
			};
			return sinon.stub(fs, name).callsFake(fake as never);
		}
	);
	return {
		own,
		mount(dev?: bigint, noBirthTime: boolean | 'change time' = false): void {
			device = dev;
			unborn = noBirthTime;
		},
		report(file: string, fields?: IReportedFile): void {
			if (fields) files.set(file, fields);
			else files.delete(file);
		},
		restore(): void {
			for (const stub of stubs) stub.restore();
		}
	};
}
