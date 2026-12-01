import React, { useEffect, useState } from 'react';
import { Activity, AlertTriangle, ArrowUpRight, Bell, Clapperboard, FlaskConical, LayoutDashboard, LoaderCircle, Plus, Radio, RefreshCw, Settings, Sparkles } from 'lucide-react';
import { api } from '../lib/api';

const nav = [['Dashboard', LayoutDashboard], ['Channel Manager', Radio], ['Trending Topics', FlaskConical], ['Content Generator', Clapperboard], ['Settings', Settings]];

export default function Studio() {
  const [page, setPage] = useState('Dashboard');
  const [channels, setChannels] = useState([]);
  const [niches, setNiches] = useState([]);
  const [trends, setTrends] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [dashboard, setDashboard] = useState(null);
  const [settings, setSettings] = useState({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const [d, c, n, t, p, j, s] = await Promise.all([
        api('/dashboard'), api('/channels'), api('/niches'), api('/trends'), api('/content'), api('/jobs'), api('/settings'),
      ]);
      setDashboard(d); setChannels(c); setNiches(n); setTrends(t); setDrafts(p); setJobs(j); setSettings(s); setError('');
    } catch (e) { setError(e.message); }
  }
  useEffect(() => { load(); const timer = setInterval(load, 12000); return () => clearInterval(timer); }, []);
  async function act(fn, message) {
    setBusy(true); setError('');
    try { await fn(); setNotice(message); setTimeout(() => setNotice(''), 3000); await load(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  return <div className="app-shell">
    <aside className="sidebar"><div className="brand"><div className="brand-mark text-white"><Sparkles size={19}/></div><div><b>CONTENT<span>OS</span></b><small>AI STUDIO</small></div></div>
      <div className="workspace"><div className="workspace-icon">U</div><div><b>My workspace</b><small>{channels.length} channel profiles</small></div></div>
      <div className="nav-label">WORKSPACE</div><nav>{nav.map(([label, Icon]) => <button key={label} className={`nav-item ${page === label ? 'selected' : ''}`} onClick={() => setPage(label)}><Icon size={17}/><span>{label}</span></button>)}</nav>
      <div className="sidebar-bottom"><div className="plan-card"><div className="plan-line"><span className="live-dot"/> LOCAL ENGINE</div><p>Simulation is <b>ON</b>. Public publishing requires account authorization.</p></div><div className="profile"><div className="avatar">U</div><div><b>Workspace owner</b><small>Local instance</small></div></div></div>
    </aside>
    <main className="main"><header className="topbar"><div className="crumb"><span>Workspace</span><b>/</b><strong>{page}</strong></div><div className="top-actions"><div className="health"><span className={`live-dot ${error?'offline':''}`}/>{error?'Backend unavailable':dashboard?'System operational':'Connecting…'}</div><button className="icon-btn"><Bell size={18}/></button><div className="top-avatar">U</div></div></header>
      <div className="page-content"><div className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line"/> CREATOR WORKSPACE</div><h1>{page === 'Dashboard' ? 'Your content engine, at a glance.' : page}</h1><p>Manage independent channels and review the studio pipeline.</p></div><button className="button secondary" onClick={() => act(load, 'Workspace refreshed')}><RefreshCw size={15}/> Refresh</button></div>
        {error && <div className="error-banner"><AlertTriangle size={17}/>{error}</div>}{notice && <div className="toast">{notice}</div>}{!dashboard && !error && <div className="loading"><LoaderCircle className="spin"/> Connecting to local studio…</div>}
        {page === 'Dashboard' && <Dashboard data={dashboard} channels={channels} trends={trends} jobs={jobs} onNavigate={setPage}/>}
        {page === 'Channel Manager' && <ChannelManager channels={channels} niches={niches} act={act} busy={busy}/>}
        {page === 'Trending Topics' && <TrendManager trends={trends} niches={niches} act={act} busy={busy}/>}
        {page === 'Content Generator' && <ContentManager channels={channels} drafts={drafts} act={act} busy={busy}/>}
        {page === 'Settings' && <section className="panel coming-main"><h2>Local settings</h2><p>Simulation: {settings.simulation_mode ? 'Enabled' : 'Disabled'} · Timezone: {settings.timezone} · Model: {settings.ollama_model}</p><p>Provider credentials are configured server-side in the project .env file.</p></section>}
        <footer><span>UNIVERSAL AI CONTENT STUDIO <b>·</b> LOCAL FIRST</span><span>Simulation mode {settings.simulation_mode ? 'enabled' : 'disabled'} <i className="live-dot"/></span></footer>
      </div>
    </main>
  </div>;
}

function Dashboard({data, channels, trends, jobs, onNavigate}) {
  const metrics = [['Connected channels', data?.total_channels || 0, Radio], ['Drafts generated', data?.generated_today || 0, Clapperboard], ['Queued jobs', data?.pending_jobs || 0, Activity], ['Published today', data?.published_today || 0, ArrowUpRight]];
  return <><div className="hero-strip"><div className="hero-copy"><div className="hero-icon"><Sparkles size={20}/></div><div><div className="hero-title">Your studio is ready to create <span className="hero-pill">SIMULATION</span></div><p>Draft generation is active. Live publishing is not enabled.</p></div></div><button className="button white" onClick={() => onNavigate('Content Generator')}><Plus size={16}/> New content</button></div>
    <div className="stats-grid">{metrics.map(([name, value, Icon]) => <div className="stat-card" key={name}><div className="stat-top"><span>{name}</span><div className="stat-icon purple"><Icon size={16}/></div></div><div className="stat-value">{value}</div><div className="stat-sub"><span className="muted-dot"/> Platform-confirmed data only</div></div>)}</div>
    <div className="dashboard-grid"><section className="panel"><div className="panel-header"><div><h2>Your channels</h2><p>Independent content pipelines</p></div><button className="text-button" onClick={() => onNavigate('Channel Manager')}>Manage <ArrowUpRight size={14}/></button></div>
      {channels.length ? <div className="channel-list">{channels.map(c => <div className="channel-row" key={c.id}><div className={`channel-logo ${c.platform}`}>{c.platform === 'youtube' ? '▶' : '◎'}</div><div className="channel-info"><b>{c.name}</b><small>{c.platform} · {c.language} · {c.posts_per_day}/day</small></div><span className="badge active">Active</span></div>)}</div> : <Empty icon={Radio} title="No channel profiles" body="Add a channel profile and choose its niche." action={() => onNavigate('Channel Manager')}/>}</section>
      <section className="panel"><div className="panel-header"><div><h2>Recent topics</h2><p>Source-linked discoveries</p></div><button className="text-button" onClick={() => onNavigate('Trending Topics')}>Explore <ArrowUpRight size={14}/></button></div>
        {trends.length ? trends.slice(0, 5).map(t => <div className="trend-row" key={t.id}><span className="trend-rank">•</span><div><b>{t.topic}</b><small>{t.source_name}</small></div><span className="score">{Math.round(t.trend_score * 100)}</span></div>) : <Empty icon={FlaskConical} title="No topics discovered" body="Refresh a niche feed to collect recent topics." action={() => onNavigate('Trending Topics')}/>}</section></div>
    <section className="panel queue-panel"><div className="panel-header"><div><h2>Pipeline activity</h2><p>Persistent jobs across channels</p></div></div>{jobs.length ? jobs.slice(0, 5).map(j => <div className="job-row" key={j.id}><div className={`job-icon ${j.status}`}><Activity size={14}/></div><div className="job-info"><b>Content job #{j.id}</b><small>{j.stage.replaceAll('_', ' ')} · {new Date(j.created_at).toLocaleString()}</small></div><span className={`job-status ${j.status}`}>{j.status}</span></div>) : <p className="muted">Queue is empty. New drafts show here as they are created.</p>}</section>
  </>;
}

function Empty({icon: Icon, title, body, action}) { return <div className="empty"><div className="empty-icon"><Icon size={19}/></div><b>{title}</b><p>{body}</p>{action && <button className="text-button" onClick={action}>Open module <ArrowUpRight size={14}/></button>}</div>; }

function ChannelManager({channels, niches, act, busy}) {
  const [name, setName] = useState(''); const [platform, setPlatform] = useState('youtube'); const [niche, setNiche] = useState(''); const [language, setLanguage] = useState('English');
  useEffect(() => { if (niches.length && !niche) setNiche(String(niches.find(n => n.name === 'Technology')?.id || niches[0].id)); }, [niches, niche]);
  async function submit(e) { e.preventDefault(); await act(() => api('/channels', {method:'POST', body:JSON.stringify({name, platform, niche_id:Number(niche), language})}), 'Channel profile added'); setName(''); }
  return <><form className="panel form-panel" onSubmit={submit}><div className="form-title"><div><h2>Add a channel profile</h2><p>Each channel keeps its own niche and publishing preferences.</p></div></div><div className="form-grid"><label>Channel name<input value={name} onChange={e=>setName(e.target.value)} required placeholder="e.g. Everyday Tech"/></label><label>Platform<select value={platform} onChange={e=>setPlatform(e.target.value)}><option value="youtube">YouTube</option><option value="instagram">Instagram</option></select></label><label>Niche<select value={niche} onChange={e=>setNiche(e.target.value)}>{niches.map(n=><option key={n.id} value={n.id}>{n.name}{n.sensitivity==='high'?' · stronger review':''}</option>)}</select></label><label>Language<select value={language} onChange={e=>setLanguage(e.target.value)}>{['English','Hindi','Hinglish'].map(x=><option key={x}>{x}</option>)}</select></label></div><div className="form-bottom"><span>Profiles start in manual mode. Platform OAuth connection is separate.</span><button className="button primary" disabled={busy || !name || !niche}><Plus size={15}/> Add profile</button></div></form>
    <div className="channels-grid">{channels.map(c => <article className="channel-card" key={c.id}><div className="channel-card-top"><div className={`channel-logo large ${c.platform}`}>{c.platform==='youtube'?'▶':'◎'}</div><span className={`badge ${c.external_id?'active':'paused'}`}>{c.external_id?'Connected':'Not connected'}</span></div><div className="channel-card-name"><h3>{c.name}</h3></div><div className="channel-platform">{c.platform} · {niches.find(n=>n.id===c.niche_id)?.name || 'Custom niche'} · {c.language}</div><div className="channel-divider"/><div className="channel-kpis"><div><small>DAILY GOAL</small><b>{c.posts_per_day} posts</b></div><div><small>TIMEZONE</small><b>{c.timezone}</b></div><div><small>STATUS</small><b>Manual</b></div></div><button className="channel-manage" onClick={()=>{window.location.href=`http://127.0.0.1:8000/api/oauth/${c.platform}/start?channel_id=${c.id}`}}>Connect / refresh account <ArrowUpRight size={14}/></button></article>)}</div>
  </>;
}

function TrendManager({trends, niches, act, busy}) {
  const [niche, setNiche] = useState('');
  return <><section className="panel trend-tools"><div><h2>Source-based discovery</h2><p>RSS sources only. Relevance values are estimates, not live search statistics.</p></div><div className="trend-controls"><select value={niche} onChange={e=>setNiche(e.target.value)}><option value="">Choose niche</option>{niches.map(n=><option key={n.id} value={n.id}>{n.name}</option>)}</select><button className="button primary" disabled={!niche || busy} onClick={()=>act(()=>api(`/trends/discover/${niche}`,{method:'POST'}),'Discovery finished')}><RefreshCw size={15}/> Refresh</button></div></section><section className="panel trend-table">{trends.length ? trends.map(t=><div className="trend-row" key={t.id}><span className="trend-rank">•</span><div><b>{t.topic}</b><small>{t.summary || t.source_name}</small></div><a className="source-link" href={t.source_url} target="_blank" rel="noreferrer">Source <ArrowUpRight size={12}/></a></div>) : <Empty icon={FlaskConical} title="No topics collected" body="RSS discovery currently includes starter feeds for technology, science, and gaming."/>}</section></>;
}

function ContentManager({channels, drafts, act, busy}) {
  const [channel, setChannel] = useState(''); const [topic, setTopic] = useState(''); const [language, setLanguage] = useState('English');
  useEffect(() => { if (channels.length && !channel) setChannel(String(channels[0].id)); }, [channels, channel]);
  async function submit(e) { e.preventDefault(); await act(()=>api('/content/generate',{method:'POST',body:JSON.stringify({channel_id:Number(channel),topic,language})}),'Draft queued for script generation'); setTopic(''); }
  return <div className="studio-grid"><section className="panel generator-form"><div className="panel-header"><div><h2>New short-form draft</h2><p>Original script tied to one channel.</p></div></div><form onSubmit={submit}><label>Destination channel<select required value={channel} onChange={e=>setChannel(e.target.value)}><option value="">Select a channel</option>{channels.map(c=><option key={c.id} value={c.id}>{c.name} · {c.platform}</option>)}</select></label><label>Topic<input value={topic} onChange={e=>setTopic(e.target.value)} minLength="3" required placeholder="What should this short cover?"/></label><label>Language<select value={language} onChange={e=>setLanguage(e.target.value)}>{['English','Hindi','Hinglish'].map(x=><option key={x}>{x}</option>)}</select></label><div className="callout"><AlertTriangle size={16}/><span>Drafts require source and rights review. Creating a script never publishes anything.</span></div><button className="button primary wide" disabled={!channel || !topic || busy}><Sparkles size={16}/> Generate draft</button></form><label className="asset-upload">Import authorized video footage<input type="file" accept="video/mp4,video/quicktime,video/webm,video/x-matroska" onChange={async e=>{const file=e.target.files?.[0];if(!file||!channel)return;const form=new FormData();form.append('channel_id',channel);form.append('rights','user_owned');form.append('file',file);await act(()=>fetch('http://127.0.0.1:8000/api/assets/import',{method:'POST',body:form}).then(async r=>{if(!r.ok)throw new Error((await r.json()).detail||'Import failed');return r.json()}),'Authorized footage imported');e.target.value=''}}/></label></section><section className="panel"><div className="panel-header"><div><h2>Recent drafts</h2><p>Channel-specific content</p></div></div>{drafts.length ? drafts.map(d=><article className="draft" key={d.id}><div className="draft-icon"><Clapperboard size={16}/></div><div className="draft-body"><b>{d.title || d.topic}</b><p>{d.script || d.topic}</p><div>Channel #{d.channel_id} · {d.language} · {d.status}</div>{d.rendered_url&&<a className="source-link" href={`http://127.0.0.1:8000${d.rendered_url}`} target="_blank" rel="noreferrer">Rendered file <ArrowUpRight size={12}/></a>}<button className="text-button" onClick={()=>act(()=>api(`/content/${d.id}/render`,{method:'POST'}),'Render finished')}>Render with channel footage <ArrowUpRight size={12}/></button></div></article>) : <Empty icon={Clapperboard} title="No drafts yet" body="Choose a channel and topic to start."/>}</section></div>;
}
