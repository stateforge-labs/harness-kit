const body = await Bun.stdin.text(); await Bun.write(Bun.stdout, body.length ? "{}\n" : "{}\n");
