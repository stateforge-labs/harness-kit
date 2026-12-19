const url = process.argv[2]!;
for (let i = 0; i < 3; i++) { const t = performance.now(); const r = await fetch(url, { method: "POST", body: JSON.stringify({ i }), headers: { "content-type": "application/json" } }); console.log(i, r.status, await r.text(), (performance.now() - t).toFixed(1) + "ms"); }
