import os,json,sys,collections,glob
from datetime import datetime
def ts(s):
    try: return datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()*1000
    except Exception: return None
bad=0
def lines(p):
    global bad
    for l in open(p,errors='replace'):
        try: yield json.loads(l)
        except Exception: bad+=1
def pct(v,p):
    v=sorted(v); 
    if not v: return None
    k=(len(v)-1)*p/100; i=int(k); j=min(i+1,len(v)-1)
    return v[i]+(v[j]-v[i])*(k-i)
groups=collections.defaultdict(list); tot=collections.Counter()
def add(g,gap):
    tot[g]+=1
    if gap is not None and gap>=0: groups[g].append(gap)
base=os.path.expanduser('~/.claude/projects')
excluded_sub=0; sess=0
for r,d,fs in os.walk(base,followlinks=True):
    if 'subagents' in r.split(os.sep):
        excluded_sub+=sum(f.endswith('.jsonl') for f in fs); continue
    for f in fs:
        if not f.endswith('.jsonl'): continue
        t0=None; hookt=None; hookn=None; ep=None; first_tool=[]; side=False
        for x in lines(os.path.join(r,f)):
            if x.get('isSidechain'): side=True
            t=ts(x.get('timestamp','')) if x.get('timestamp') else None
            if t is None: continue
            if t0 is None or t<t0: t0=t
            if ep is None and x.get('entrypoint'): ep=x['entrypoint']
            a=x.get('attachment')
            if isinstance(a,dict) and a.get('type')=='hook_success' and a.get('hookEvent')=='SessionStart':
                if hookt is None or t<hookt: hookt=t; hookn=str(a.get('hookName','')).split(':')[-1]
            if x.get('type')=='assistant':
                c=(x.get('message') or {}).get('content')
                if isinstance(c,list) and any(isinstance(b,dict) and b.get('type')=='tool_use' for b in c):
                    first_tool.append(t)
        if side: excluded_sub+=1; continue
        if t0 is None: continue
        sess+=1
        kind={'cli':'interactive(cli)','sdk-cli':'headless(sdk-cli)'}.get(ep,'other('+str(ep)+')')
        src=hookn if hookn in('startup','resume','clear','compact') else 'nohook'
        ft=min(first_tool) if first_tool else None
        # variant A: from earliest record
        add(('A earliest-record',kind,'all'),None if ft is None else ft-t0)
        add(('A earliest-record',kind,src),None if ft is None else ft-t0)
        # variant B: from SessionStart hook record, first tool after it
        if hookt is not None:
            ftb=min([x for x in first_tool if x>=hookt],default=None)
            add(('B hook-record',kind,'all'),None if ftb is None else ftb-hookt)
            add(('B hook-record',kind,src),None if ftb is None else ftb-hookt)
# codex
cx=0
for p in glob.glob(os.path.expanduser('~/.codex/sessions/**/*.jsonl'),recursive=True):
    t0=None;ft=None
    for x in lines(p):
        t=ts(x.get('timestamp','')) if x.get('timestamp') else None
        if t is None: continue
        if t0 is None: t0=t
        pl=x.get('payload') or {}
        if ft is None and x.get('type')=='response_item' and pl.get('type') in('function_call','custom_tool_call','local_shell_call'): ft=t
    if t0 is None: continue
    cx+=1
    add(('codex','all','all'),None if ft is None else ft-t0)
out=['group\tn_sessions\tn_with_tool\tp5\tp25\tp50\tp95\t<200ms\t<600ms\t<1s']
for g in sorted(tot):
    v=groups[g]; n=len(v)
    sh=lambda th: f'{100*sum(1 for y in v if y<th)/n:.0f}%' if n else '-'
    f=lambda p: f'{pct(v,p):.0f}' if n else '-'
    out.append('/'.join(g)+f'\t{tot[g]}\t{n}\t{f(5)}\t{f(25)}\t{f(50)}\t{f(95)}\t{sh(200)}\t{sh(600)}\t{sh(1000)}')
out.append(f'bad_lines={bad} sessions={sess} subagent_excluded={excluded_sub} codex={cx}')
print('\n'.join(out))
