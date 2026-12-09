"use client";

import {
  Activity,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  CircleAlert,
  ClipboardList,
  GraduationCap,
  LockKeyhole,
  LogOut,
  MapPin,
  Plus,
  Presentation,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Users,
  X
} from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

const resourceConfig = {
  students: {
    title: "Students",
    singular: "student",
    subtitle: "Profiles, programmes and campus enrolment",
    icon: Users,
    fields: [
      { key: "name", label: "Full name", type: "text" },
      { key: "email", label: "University email", type: "email" },
      { key: "program", label: "Programme", type: "text" },
      { key: "campus", label: "Campus", type: "campus" },
      { key: "year", label: "Year of study", type: "number" }
    ],
    columns: [["name", "Student"], ["email", "Email"], ["program", "Programme"], ["campus", "Campus"], ["year", "Year"]]
  },
  courses: {
    title: "Courses",
    singular: "course",
    subtitle: "Shared course catalogue across campuses",
    icon: BookOpen,
    fields: [
      { key: "name", label: "Course name", type: "text" },
      { key: "department", label: "Department", type: "text" },
      { key: "credits", label: "Credit hours", type: "number" },
      { key: "campus", label: "Campus", type: "campus" }
    ],
    columns: [["name", "Course"], ["department", "Department"], ["credits", "Credits"], ["campus", "Campus"]]
  },
  lecturers: {
    title: "Lecturers",
    singular: "lecturer",
    subtitle: "Teaching staff and departmental affiliations",
    icon: Presentation,
    fields: [
      { key: "name", label: "Full name", type: "text" },
      { key: "email", label: "University email", type: "email" },
      { key: "department", label: "Department", type: "text" },
      { key: "campus", label: "Campus", type: "campus" }
    ],
    columns: [["name", "Lecturer"], ["email", "Email"], ["department", "Department"], ["campus", "Campus"]]
  },
  results: {
    title: "Exam results",
    singular: "result",
    subtitle: "Versioned results replicated to available campuses",
    icon: ClipboardList,
    fields: [
      { key: "studentId", label: "Student ID", type: "text" },
      { key: "courseId", label: "Course ID", type: "text" },
      { key: "grade", label: "Grade", type: "text" },
      { key: "semester", label: "Semester", type: "text" },
      { key: "campus", label: "Campus", type: "campus" }
    ],
    columns: [["studentId", "Student"], ["courseId", "Course"], ["grade", "Grade"], ["semester", "Semester"], ["campus", "Campus"]]
  }
} as const;

type Resource = keyof typeof resourceConfig;
type RecordRow = Record<string, string | number> & { id: string; version: number };
type User = { email: string; name: string; role: "admin" | "registrar" | "exams"; campus: string };
type DatabaseStatus = { name: string; online: boolean };
type NodeStatus = {
  name: string;
  online: boolean;
  site?: string;
  database?: string;
  pendingEvents: number | null;
};
type ReplicationStatus = {
  state: "synchronized" | "replicating" | "degraded";
  pendingEvents: number;
  sampledAt: string;
};
type ReplicaStatus = {
  available: boolean;
  setName: string | null;
  sampledAt: string;
  primary: string | null;
  healthyMembers: number | null;
  votingMembers: number | null;
  majorityRequired: number | null;
  writeAvailable: boolean | null;
  nodes: Array<{
    name: string;
    online: boolean | null;
    state: string;
    primary: boolean;
    lagMs: number | null;
  }>;
};

function ModalDialog({
  children,
  className,
  labelledBy,
  onClose
}: {
  children: ReactNode;
  className: string;
  labelledBy: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={className}
      aria-labelledby={labelledBy}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {children}
    </dialog>
  );
}
const resourceKeys = Object.keys(resourceConfig) as Resource[];
const campuses = ["Campus A", "Campus B", "Campus C"];

function initials(name: string) {
  return name.split(/\s+/).map((part) => part[0]).slice(0, 2).join("").toUpperCase();
}

async function readResponse<T>(response: Response): Promise<T> {
  let body: { error?: string } & T;
  try {
    body = await response.json();
  } catch {
    if (response.status >= 500) {
      throw new Error("The backend is unavailable. Start the middleware and check MONGO_URI in the root .env file.");
    }
    throw new Error("The server returned an unreadable response. Please try again.");
  }
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin",
    cache: "no-store"
  });
  return readResponse<T>(response);
}

function canManage(user: User, resource: Resource) {
  if (user.role === "admin") return true;
  if (user.role === "registrar") return resource !== "results";
  return user.role === "exams" && resource === "results";
}

function roleName(role: User["role"]) {
  if (role === "admin") return "Administrator";
  if (role === "registrar") return "Registrar";
  return "Examinations officer";
}

export default function Home() {
  const [user, setUser] = useState<User | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authLoading, setAuthLoading] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [resource, setResource] = useState<Resource>("students");
  const [records, setRecords] = useState<Record<Resource, RecordRow[]>>({
    students: [],
    courses: [],
    lecturers: [],
    results: []
  });
  const [nodes, setNodes] = useState<NodeStatus[]>([]);
  const [databaseStatus, setDatabaseStatus] = useState<DatabaseStatus | null>(null);
  const [replicationStatus, setReplicationStatus] = useState<ReplicationStatus | null>(null);
  const [replicaSet, setReplicaSet] = useState<ReplicaStatus | null>(null);
  const [counts, setCounts] = useState<Record<Resource, number>>({
    students: 0,
    courses: 0,
    lecturers: 0,
    results: 0
  });
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<RecordRow | null>(null);
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RecordRow | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");

  useEffect(() => {
    let active = true;
    apiRequest<{ user: User }>("/auth/me")
      .then(({ user: currentUser }) => {
        if (active) setUser(currentUser);
      })
      .catch(() => {
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });
    return () => { active = false; };
  }, []);

  const request = useCallback(async <T,>(path: string, options?: RequestInit) => {
    try {
      return await apiRequest<T>(path, options);
    } catch (reason) {
      if (reason instanceof Error && reason.message === "Sign in to continue.") setUser(null);
      throw reason;
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError("");
    try {
      const healthRequest = apiRequest<{
        nodes: NodeStatus[];
        databaseStatus: DatabaseStatus;
        replicationStatus: ReplicationStatus;
        replicaSet: ReplicaStatus;
      }>("/health").then((health) => {
        setNodes(health.nodes || []);
        setDatabaseStatus(health.databaseStatus || null);
        setReplicationStatus(health.replicationStatus || null);
        setReplicaSet(health.replicaSet || null);
        return health;
      });
      const [, summary, ...collections] = await Promise.all([
        healthRequest,
        request<{ counts: Record<Resource, number> }>("/api/summary"),
        ...resourceKeys.map((key) => request<{ records: RecordRow[] }>(`/api/${key}`))
      ]);
      setCounts(summary.counts);
      setRecords(Object.fromEntries(
        resourceKeys.map((key, index) => [key, collections[index].records])
      ) as Record<Resource, RecordRow[]>);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load university records.");
    } finally {
      setLoading(false);
    }
  }, [request, user]);

  useEffect(() => {
    if (user) void refresh();
  }, [user, refresh]);

  const currentConfig = resourceConfig[resource];
  const CurrentIcon = currentConfig.icon;
  const canEdit = user ? canManage(user, resource) : false;
  const filteredRecords = useMemo(() => records[resource].filter((record) =>
    Object.values(record).some((value) => String(value).toLowerCase().includes(search.toLowerCase()))
  ), [records, resource, search]);
  const onlineCount = nodes.filter((node) => node.online).length;

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setAuthBusy(true);
    setLoginError("");
    try {
      const result = await apiRequest<{ user: User }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password })
      });
      setPassword("");
      setUser(result.user);
    } catch (reason) {
      setLoginError(reason instanceof Error ? reason.message : "Sign-in failed. Please try again.");
    } finally {
      setAuthBusy(false);
    }
  }

  async function signOut() {
    setError("");
    try {
      await apiRequest("/auth/logout", { method: "POST" });
      setUser(null);
      setRecords({ students: [], courses: [], lecturers: [], results: [] });
      setNodes([]);
      setDatabaseStatus(null);
      setReplicationStatus(null);
      setReplicaSet(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not sign out. Please try again.");
    }
  }

  function openCreate() {
    setEditing(null);
    setFormValues(Object.fromEntries(resourceConfig[resource].fields.map((field) => [field.key, ""])));
    setCreating(true);
    setError("");
    setFormError("");
  }

  function openEdit(record: RecordRow) {
    setEditing(record);
    setFormValues(Object.fromEntries(resourceConfig[resource].fields.map((field) => [
      field.key,
      String(record[field.key] ?? "")
    ])));
    setCreating(true);
    setError("");
    setFormError("");
  }

  async function saveRecord(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setFormError("");
    try {
      const payload: Record<string, string | number> = Object.fromEntries(
        resourceConfig[resource].fields.map((field) => [
          field.key,
          field.type === "number" ? Number(formValues[field.key]) : formValues[field.key].trim()
        ])
      );
      if (!editing && formValues.id?.trim()) payload.id = formValues.id.trim();
      if (Object.values(payload).some((value) => value === "" || Number.isNaN(value))) {
        throw new Error("Complete every field with a valid value.");
      }

      await request<{ acknowledged: boolean; writeConcern: string }>(
        editing ? `/api/${resource}/${encodeURIComponent(editing.id)}` : `/api/${resource}`,
        {
          method: editing ? "PUT" : "POST",
          body: JSON.stringify(editing ? { ...payload, expectedVersion: editing.version } : payload)
        }
      );
      setCreating(false);
      setNotice(`${currentConfig.singular[0].toUpperCase()}${currentConfig.singular.slice(1)} ${editing ? "saved" : "created"} on a campus node. Replication is continuing asynchronously.`);
      window.setTimeout(() => setNotice(""), 4500);
      await refresh();
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : "Could not save this record.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteRecord(record: RecordRow) {
    setDeletingId(record.id);
    setError("");
    try {
      await request<{ acknowledged: boolean; writeConcern: string }>(
        `/api/${resource}/${encodeURIComponent(record.id)}`,
        {
          method: "DELETE",
          body: JSON.stringify({ expectedVersion: record.version })
        }
      );
      setDeleteTarget(null);
      setRecords((current) => ({
        ...current,
        [resource]: current[resource].filter((item) => item.id !== record.id)
      }));
      setCounts((current) => ({
        ...current,
        [resource]: Math.max(0, current[resource] - 1)
      }));
      setNotice(`${currentConfig.singular[0].toUpperCase()}${currentConfig.singular.slice(1)} deleted locally and queued for replication to other campuses.`);
      window.setTimeout(() => setNotice(""), 4500);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not delete this record.");
    } finally {
      setDeletingId(null);
    }
  }

  if (authLoading) {
    return <main className="auth-loading"><div className="loading-mark">C</div><span>Connecting securely...</span></main>;
  }

  if (!user) {
    return (
      <main className="login-page">
        <section className="login-art" aria-label="CampusLink">
          <a className="brand brand-light" href="#"><span className="brand-mark">C</span><span>Campus<span className="brand-muted">Link</span></span></a>
          <div className="login-message">
            <span className="eyebrow">ONE UNIVERSITY. CONNECTED CAMPUSES.</span>
            <h1>Academic records,<br />in sync.</h1>
            <p>One secure workspace for student information across every campus.</p>
            <div className="campus-preview"><span className="pulse-dot" /> Three campus APIs <span className="preview-divider" /> Three Atlas databases</div>
          </div>
          <div className="art-grid" aria-hidden="true"><i /><i /><i /><i /><i /><i /><i /><i /><i /></div>
        </section>

        <section className="login-panel">
          <form className="login-card" onSubmit={signIn}>
            <div className="mobile-brand brand"><span className="brand-mark">C</span><span>Campus<span className="brand-muted">Link</span></span></div>
            <div className="login-heading-icon"><GraduationCap size={21} /></div>
            <span className="eyebrow">SECURE WORKSPACE</span>
            <h2>Sign in to CampusLink</h2>
            <p>Use your university account to access campus records.</p>

            <label className="login-field">
              <span>University email</span>
              <input
                type="email"
                autoComplete="username"
                required
                placeholder="name@university.edu"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>
            <label className="login-field">
              <span>Password</span>
              <input
                type="password"
                autoComplete="current-password"
                required
                placeholder="Enter your password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {loginError && <div className="login-error"><CircleAlert size={15} />{loginError}</div>}
            <button className="primary-button login-button" type="submit" disabled={authBusy}>
              {authBusy ? "Signing in..." : "Sign in"}
              {!authBusy && <ArrowRight size={16} />}
            </button>
            <div className="login-hint"><LockKeyhole size={15} /><span>Protected by an encrypted, HttpOnly session.</span></div>
            <div className="login-foot">Need access? Contact your system administrator.</div>
          </form>
        </section>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <a className="brand sidebar-brand" href="#"><span className="brand-mark">C</span><span>Campus<span className="brand-muted">Link</span></span></a>
        <div className="workspace-label">UNIVERSITY WORKSPACE</div>
        <div className="workspace-card">
          <span className="workspace-icon"><GraduationCap size={17} /></span>
          <span><strong>University Network</strong><small>{user.campus}</small></span>
          <ChevronDown className="chevron" size={16} />
        </div>
        <div className="nav-label">DATA MANAGEMENT</div>
        <nav className="main-nav" aria-label="Data management">
          {resourceKeys.map((key) => {
            const ResourceIcon = resourceConfig[key].icon;
            return (
              <button
                key={key}
                className={`nav-item ${resource === key ? "active" : ""}`}
                onClick={() => { setResource(key); setSearch(""); setError(""); }}
              >
                <ResourceIcon size={17} />
                <span>{resourceConfig[key].title}</span>
                <span className="nav-count">{counts[key]}</span>
              </button>
            );
          })}
        </nav>

        <div className="sidebar-bottom">
          <div className="network-card">
            <div className="network-heading"><span className="network-live" /> NETWORK STATUS</div>
            <strong>{onlineCount} of {nodes.length || 3} campus APIs online</strong>
            <div className="network-bars">{[0, 1, 2].map((index) => <i key={index} className={index < onlineCount ? "online" : ""} />)}</div>
            <small>Atlas write quorum: {replicaSet?.writeAvailable === true ? "available" : replicaSet?.writeAvailable === false ? "unavailable" : "unknown"}</small>
          </div>
          <div className="user-card">
            <span className="user-avatar">{initials(user.name)}</span>
            <span className="user-details"><strong>{user.name}</strong><small>{roleName(user.role)}</small></span>
            <button className="signout-button" onClick={() => void signOut()} title="Sign out" aria-label="Sign out">
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>

      <section className="main-content">
        <header className="topbar">
          <div className="breadcrumb">Workspace <span>/</span> <strong>{currentConfig.title}</strong></div>
          <div className="top-actions">
            <span className="secure-label"><i /> Secure session</span>
            <button className="icon-button refresh-button" aria-label="Refresh data" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw size={15} className={loading ? "spin-icon" : ""} />
            </button>
            {canEdit && (
              <button className="primary-button top-add" onClick={openCreate}>
                <Plus size={15} /><span>Add {currentConfig.singular}</span>
              </button>
            )}
          </div>
        </header>

        <div className="page-content">
          <div className="page-heading">
            <div>
              <div className="date-label">ACADEMIC RECORDS <span>•</span> LIVE</div>
              <h1>{currentConfig.title}</h1>
              <p>{currentConfig.subtitle}</p>
            </div>
            <div className="sync-status">
              <span className="sync-icon"><ShieldCheck size={17} /></span>
              <span><strong>{replicaSet?.primary ? "Atlas primary elected" : "Atlas status observed"}</strong><small>{replicaSet?.primary || "Replica telemetry unavailable"}</small></span>
            </div>
          </div>

          {error && <div className="alert error-alert"><CircleAlert size={16} /><p>{error}</p><button onClick={() => setError("")} aria-label="Dismiss error"><X size={15} /></button></div>}
          {notice && <div className="alert success-alert"><Check size={16} /><p>{notice}</p><button onClick={() => setNotice("")} aria-label="Dismiss notification"><X size={15} /></button></div>}

          <div className="metrics-grid">
            <article className="metric-card">
              <div className="metric-top"><span>Total {currentConfig.title.toLowerCase()}</span><span className="metric-icon purple"><CurrentIcon size={17} /></span></div>
              <strong>{counts[resource].toLocaleString()}</strong>
              <small><span className="metric-dot" /> Current campus replica view</small>
            </article>
            <article className="metric-card">
              <div className="metric-top"><span>Active campuses</span><span className="metric-icon mint"><MapPin size={17} /></span></div>
              <strong>{onlineCount}<small className="metric-total"> / {nodes.length || 3}</small></strong>
              <small><span className="metric-dot" /> Campus API services reachable</small>
            </article>
            <article className="metric-card">
              <div className="metric-top"><span>Atlas write quorum</span><span className="metric-icon blue"><Activity size={17} /></span></div>
              <strong>{replicaSet?.writeAvailable === true ? "Available" : replicaSet?.writeAvailable === false ? "Unavailable" : "Unknown"}</strong>
              <small><span className={`metric-dot ${replicaSet?.writeAvailable === true ? "" : "warning-dot"}`} /> Atlas replica-set status</small>
            </article>
          </div>

          <section className="campus-strip">
            <div className="strip-copy">
              <span className="strip-icon"><Activity size={16} /></span>
              <span><strong>Campus network</strong><small>Independent nodes with automatic failover</small></span>
            </div>
            <div className="campus-pills">
              {nodes.map((node) => (
                <span className={`campus-pill ${node.online ? "" : "offline"}`} key={node.name}>
                  <i /><span><strong>{node.site || node.name}</strong><small>{node.database || "database unavailable"}</small></span>
                </span>
              ))}
            </div>
          </section>

          <section className="database-sync-strip" aria-label="Campus database synchronization">
            <div className="replica-heading">
              <span className="replica-icon"><Activity size={15} /></span>
              <div><strong>Campus replication</strong><small>Node-local writes with durable asynchronous delivery</small></div>
              <span className={`replica-quorum ${replicationStatus?.state === "synchronized" ? "available" : ""}`}>
                {replicationStatus?.state === "synchronized"
                  ? "All campus queues clear"
                  : replicationStatus?.state === "replicating"
                    ? `${replicationStatus.pendingEvents} event${replicationStatus.pendingEvents === 1 ? "" : "s"} pending`
                    : "Waiting for campus recovery"}
              </span>
            </div>
            <div className="replica-members">
              {nodes.map((node) => (
                <span className={`replica-member ${node.online ? "" : "offline"}`} key={node.name}>
                  <i />
                  <strong>{node.site || node.name}</strong>
                  <small>{node.database || "database unavailable"}</small>
                  <small>{node.online
                    ? `${node.pendingEvents ?? "?"} pending`
                    : "offline · queued updates will retry"}</small>
                </span>
              ))}
              {nodes.length === 0 && (
                <span className="replica-empty">Campus node and replication health is unavailable.</span>
              )}
              <span className={`replica-member ${databaseStatus?.online ? "" : "offline"}`}>
                <i />
                <strong>Middleware</strong>
                <small>{databaseStatus?.name || "database unavailable"}</small>
                <small>{databaseStatus?.online ? "coordinator database online" : "coordinator unavailable"}</small>
              </span>
            </div>
          </section>

          <section className="replica-strip" aria-label="MongoDB Atlas replica set">
            <div className="replica-heading">
              <span className="replica-icon"><Activity size={15} /></span>
              <div><strong>MongoDB Atlas replica set</strong><small>{replicaSet?.setName || "Replica telemetry"}</small></div>
              <span className={`replica-quorum ${replicaSet?.writeAvailable === true ? "available" : ""}`}>
                {replicaSet?.writeAvailable === true ? "Write majority available" : replicaSet?.writeAvailable === false ? "Write majority unavailable" : "Quorum status unknown"}
              </span>
            </div>
            <div className="replica-members">
              {(replicaSet?.nodes || []).map((node) => (
                <span className={`replica-member ${node.online === false ? "offline" : ""}`} key={node.name}>
                  <i />
                  <strong>{node.name}</strong>
                  <small>{node.primary ? "Primary" : node.state.toLowerCase()}</small>
                  {node.lagMs !== null && <small>{node.lagMs} ms lag</small>}
                </span>
              ))}
              {(!replicaSet?.nodes || replicaSet.nodes.length === 0) && (
                <span className="replica-empty">Atlas member telemetry is unavailable. Database and application health are reported separately.</span>
              )}
            </div>
          </section>

          <section className="records-panel">
            <div className="records-header">
              <div><h2>{currentConfig.title} directory</h2><p>{filteredRecords.length} {filteredRecords.length === 1 ? currentConfig.singular : currentConfig.title.toLowerCase()} found in the current campus replica</p></div>
              <div className="table-actions">
                <label className="search-box">
                  <Search size={15} />
                  <input aria-label="Search records" placeholder="Search records..." value={search} onChange={(event) => setSearch(event.target.value)} />
                </label>
                {search && <button className="filter-button" onClick={() => setSearch("")}>Clear</button>}
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    {currentConfig.columns.map(([key, label]) => <th key={key}>{label}</th>)}
                    <th>SYNC VERSION</th>
                    {canEdit && <th aria-label="Actions" />}
                  </tr>
                </thead>
                <tbody>
                  {filteredRecords.map((record) => (
                    <tr key={record.id}>
                      {currentConfig.columns.map(([key]) => (
                        <td key={key}>
                          {key === "name" ? (
                            <span className="name-cell"><span className="initials">{initials(String(record[key] || "?"))}</span><strong>{record[key]}</strong></span>
                          ) : key === "campus" ? (
                            <span className="campus-tag"><i />{record[key]}</span>
                          ) : key === "grade" ? (
                            <span className="grade-pill">{record[key]}</span>
                          ) : (
                            <span className={key === "email" ? "email-cell" : ""}>{record[key]}</span>
                          )}
                        </td>
                      ))}
                      <td><span className="version-pill">v{record.version}</span></td>
                      {canEdit && (
                        <td>
                          <div className="record-actions">
                            <button className="edit-button" onClick={() => openEdit(record)}>Edit</button>
                            <button
                              className="delete-button"
                              onClick={() => setDeleteTarget(record)}
                              disabled={deletingId === record.id}
                              aria-label={`Delete ${record.name || record.id}`}
                            >
                              <Trash2 size={12} />
                              {deletingId === record.id ? "Deleting" : "Delete"}
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                  {!filteredRecords.length && (
                    <tr><td className="empty-cell" colSpan={currentConfig.columns.length + (canEdit ? 2 : 1)}>{loading ? "Loading distributed records..." : "No records found. Adjust your search or add a record."}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="table-footer">
              <span>Showing <strong>{filteredRecords.length}</strong> of <strong>{counts[resource]}</strong> records</span>
              <span><i className="footer-live" /> Live replica view</span>
            </div>
          </section>

          <footer className="page-footer">
            <span>CampusLink SIS <b>•</b> University information system</span>
            <span>Versioned writes <b>·</b> Majority replication <b>·</b> Automatic recovery</span>
          </footer>
        </div>
      </section>

      {creating && (
        <ModalDialog
          className="record-modal"
          labelledBy="record-dialog-title"
          onClose={() => setCreating(false)}
        >
          <form onSubmit={saveRecord}>
            <div className="modal-heading">
              <div>
                <span className="eyebrow">{editing ? "UPDATE RECORD" : "NEW RECORD"}</span>
                <h2 id="record-dialog-title">{editing ? "Edit" : "Add"} {currentConfig.singular}</h2>
                <p>{editing ? `Local version ${editing.version}. The campus node will check it before committing.` : "A healthy campus node commits locally, then queues the change for asynchronous replication."}</p>
              </div>
              <button type="button" className="modal-close" onClick={() => setCreating(false)} aria-label="Close dialog"><X size={18} /></button>
            </div>
            {formError && <div className="alert error-alert modal-error"><CircleAlert size={16} /><p>{formError}</p><button type="button" onClick={() => setFormError("")} aria-label="Dismiss error"><X size={15} /></button></div>}
            {!editing && (
              <label className="form-field">
                <span>Record ID <small>(optional)</small></span>
                <input placeholder="Generated automatically if blank" value={formValues.id || ""} onChange={(event) => setFormValues({ ...formValues, id: event.target.value })} />
              </label>
            )}
            {currentConfig.fields.map((field) => (
              <label className="form-field" key={field.key}>
                <span>{field.label}</span>
                {field.type === "campus" ? (
                  <select required value={formValues[field.key] || ""} onChange={(event) => setFormValues({ ...formValues, [field.key]: event.target.value })}>
                    <option value="">Select campus</option>
                    {campuses.map((campus) => <option key={campus}>{campus}</option>)}
                  </select>
                ) : (
                  <input
                    required
                    type={field.type}
                    min={field.type === "number" ? 1 : undefined}
                    value={formValues[field.key] || ""}
                    onChange={(event) => setFormValues({ ...formValues, [field.key]: event.target.value })}
                  />
                )}
              </label>
            ))}
            <div className="modal-actions">
              <button type="button" className="cancel-button" onClick={() => setCreating(false)}>Cancel</button>
              <button className="primary-button" disabled={busy}>{busy ? "Saving..." : editing ? "Save changes" : "Create record"}</button>
            </div>
          </form>
        </ModalDialog>
      )}

      {deleteTarget && (
        <ModalDialog
          className="record-modal confirm-modal"
          labelledBy="delete-dialog-title"
          onClose={() => setDeleteTarget(null)}
        >
          <div className="modal-heading">
            <div>
              <span className="eyebrow">CONFIRM DELETION</span>
              <h2 id="delete-dialog-title">Delete {currentConfig.singular}?</h2>
              <p>
                {String(deleteTarget.name || deleteTarget.id)} will be hidden from campus lists.
                The deletion marker will replicate, and this record ID will remain reserved.
              </p>
            </div>
            <button type="button" className="modal-close" onClick={() => setDeleteTarget(null)} aria-label="Close dialog">
              <X size={18} />
            </button>
          </div>
          <div className="modal-actions">
            <button type="button" className="cancel-button" onClick={() => setDeleteTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="danger-button"
              onClick={() => void deleteRecord(deleteTarget)}
              disabled={deletingId === deleteTarget.id}
            >
              {deletingId === deleteTarget.id ? "Deleting..." : "Delete record"}
            </button>
          </div>
        </ModalDialog>
      )}
    </main>
  );
}
