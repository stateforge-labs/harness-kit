const r = await fetch("http://127.0.0.1:18787/health").catch(() => null);
console.log(r ? r.status : 0);
