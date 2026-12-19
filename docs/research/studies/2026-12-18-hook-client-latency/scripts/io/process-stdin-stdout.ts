const c: Buffer[] = [];
for await (const x of process.stdin) c.push(x as Buffer);
process.stdout.write("{}\n");
