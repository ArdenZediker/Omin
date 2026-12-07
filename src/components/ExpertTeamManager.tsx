import { useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ListTodo, MessageSquareText, Plus, Save, Trash2, UsersRound, X } from "lucide-react";
import { pluginRegistry } from "../plugins/registry";
import { expertDraftRegistry } from "../plugins/expertDrafts";
import { getExpertCapabilityLabel } from "../plugins/expertProfiles";
import { notifyExpertTeamTaskAssignment } from "../chat/expertTeamNotifications";
import {
  expertTeamRegistry,
  projectTeamMessages,
  projectTeamTasks,
  type ExpertTeam,
  type ExpertTeamMember,
  type ExpertTeamWorkflow,
  type ExpertTeamWorkflowPhase,
} from "../plugins/expertTeams";

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function blankTeam(): ExpertTeam {
  const now = Date.now();
  return { id: newId("team"), name: "", description: "", members: [], workflows: [], createdAt: now, updatedAt: now };
}

function blankPhase(index: number): ExpertTeamWorkflowPhase {
  return { id: newId(`phase-${index + 1}`), name: `阶段 ${index + 1}`, description: "", dependsOn: [], assignments: [] };
}

function blankWorkflow(index: number): ExpertTeamWorkflow {
  return { id: newId(`workflow-${index + 1}`), name: `协作场景 ${index + 1}`, description: "", triggers: [], phases: [blankPhase(0)] };
}

export default function ExpertTeamManager({
  initialTeam,
  createNew = false,
  draftMode = false,
  onTeamRemoved,
  onClose,
}: {
  initialTeam?: ExpertTeam;
  createNew?: boolean;
  draftMode?: boolean;
  onTeamRemoved?: (teamId: string) => void;
  onClose: () => void;
}) {
  const teams = useSyncExternalStore(expertTeamRegistry.subscribe.bind(expertTeamRegistry), expertTeamRegistry.getSnapshot.bind(expertTeamRegistry));
  const teamDrafts = useSyncExternalStore(expertDraftRegistry.subscribe.bind(expertDraftRegistry), expertDraftRegistry.getSnapshot.bind(expertDraftRegistry));
  const runVersion = useSyncExternalStore(expertTeamRegistry.subscribe.bind(expertTeamRegistry), expertTeamRegistry.getVersion.bind(expertTeamRegistry));
  const pluginVersion = useSyncExternalStore(pluginRegistry.subscribe.bind(pluginRegistry), pluginRegistry.getVersion.bind(pluginRegistry));
  const experts = useMemo(() => pluginRegistry.listExperts(), [pluginVersion]);
  const [draft, setDraft] = useState<ExpertTeam | null>(() => initialTeam ? {
    ...initialTeam,
    members: initialTeam.members.map((member) => ({ ...member })),
    workflows: (initialTeam.workflows ?? []).map((workflow) => ({
      ...workflow,
      triggers: [...workflow.triggers],
      phases: workflow.phases.map((phase) => ({
        ...phase,
        dependsOn: [...phase.dependsOn],
        assignments: phase.assignments.map((assignment) => ({ ...assignment })),
      })),
    })),
  } : createNew ? blankTeam() : null);
  const [memberExpertId, setMemberExpertId] = useState("");
  const [memberRole, setMemberRole] = useState("");
  const [error, setError] = useState("");
  const [taskFormRunId, setTaskFormRunId] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [taskOwnerMemberId, setTaskOwnerMemberId] = useState("");
  const [taskBlockedBy, setTaskBlockedBy] = useState<string[]>([]);
  const [reassignTaskId, setReassignTaskId] = useState("");
  const [reassignOwnerMemberId, setReassignOwnerMemberId] = useState("");
  const [reassignReason, setReassignReason] = useState("");
  const teamRuns = useMemo(
    () => draft ? expertTeamRegistry.listRuns(draft.id).sort((left, right) => right.updatedAt - left.updatedAt) : [],
    [draft?.id, runVersion],
  );
  const existingDraft = draft ? teams.find((team) => team.id === draft.id) : undefined;
  const canKeepLegacySingleMember = Boolean(existingDraft?.members.length === 1 && draft?.members.length === 1);

  const startCreate = () => {
    setDraft(blankTeam());
    setError("");
  };
  const startEdit = (team: ExpertTeam) => {
    setDraft({
      ...team,
      members: team.members.map((member) => ({ ...member })),
      workflows: (team.workflows ?? []).map((workflow) => ({
        ...workflow,
        triggers: [...workflow.triggers],
        phases: workflow.phases.map((phase) => ({
          ...phase,
          dependsOn: [...phase.dependsOn],
          assignments: phase.assignments.map((assignment) => ({ ...assignment })),
        })),
      })),
    });
    setError("");
  };
  const addMember = () => {
    const expert = experts.find((entry) => entry.id === memberExpertId);
    if (!expert || !memberRole.trim() || !draft || draft.members.some((member) => member.expertId === expert.id)) return;
    const member: ExpertTeamMember = {
      id: newId("member"),
      expertId: expert.id,
      name: expert.name,
      role: memberRole.trim(),
    };
    setDraft({ ...draft, members: [...draft.members, member] });
    setMemberExpertId("");
    setMemberRole("");
  };
  const updateWorkflow = (workflowId: string, update: (workflow: ExpertTeamWorkflow) => ExpertTeamWorkflow) => {
    if (!draft) return;
    setDraft({ ...draft, workflows: (draft.workflows ?? []).map((workflow) => workflow.id === workflowId ? update(workflow) : workflow) });
  };
  const updatePhase = (workflowId: string, phaseId: string, update: (phase: ExpertTeamWorkflowPhase) => ExpertTeamWorkflowPhase) => {
    updateWorkflow(workflowId, (workflow) => ({ ...workflow, phases: workflow.phases.map((phase) => phase.id === phaseId ? update(phase) : phase) }));
  };
  const save = () => {
    if (!draft) return;
    try {
      const normalized = { ...draft, name: draft.name.trim(), description: draft.description.trim() };
      if (draftMode) expertDraftRegistry.saveTeam(normalized);
      else expertTeamRegistry.save(normalized);
      setDraft(null);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const remove = (team: ExpertTeam) => {
    try {
      if (draftMode) expertDraftRegistry.removeTeam(team.id);
      else {
        expertTeamRegistry.remove(team.id);
        onTeamRemoved?.(team.id);
      }
      if (draft?.id === team.id) setDraft(null);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const openTaskForm = (runId: string) => {
    setTaskFormRunId(runId);
    setTaskTitle("");
    setTaskDescription("");
    setTaskOwnerMemberId(draft?.members[0]?.id ?? "");
    setTaskBlockedBy([]);
    setError("");
  };
  const closeTaskForm = () => {
    setTaskFormRunId("");
    setTaskTitle("");
    setTaskDescription("");
    setTaskOwnerMemberId("");
    setTaskBlockedBy([]);
  };
  const openReassignForm = (task: { id: string; ownerMemberId: string | null }) => {
    setReassignTaskId(task.id);
    setReassignOwnerMemberId("");
    setReassignReason("");
    setError("");
  };
  const closeReassignForm = () => {
    setReassignTaskId("");
    setReassignOwnerMemberId("");
    setReassignReason("");
  };
  const reassignTask = (runId: string, taskId: string) => {
    try {
      const run = expertTeamRegistry.listRuns().find((entry) => entry.id === runId);
      if (!run) throw new Error("找不到当前会话拥有的团队运行 runId");
      const task = expertTeamRegistry.reassignTask(runId, taskId, {
        ownerMemberId: reassignOwnerMemberId,
        reason: reassignReason,
      });
      closeReassignForm();
      if (run.sessionId) {
        const ownerMemberId = task.ownerMemberId;
        if (!ownerMemberId) {
          setError("重派结果缺少新负责人，通知未发送");
          return;
        }
        void notifyExpertTeamTaskAssignment({
          parentSessionId: run.sessionId,
          taskId: task.id,
          taskTitle: task.title,
          ownerMemberId,
          reason: "reassigned",
        }).then((notification) => {
          setError(
            notification === "notified"
              ? `任务已重派给 ${task.ownerMemberId}，并已通知活跃后台会话。`
              : `任务已重派给 ${task.ownerMemberId}，将由其下次派遣消费。`,
          );
        }).catch((cause: unknown) => {
          setError(`任务已重派给 ${task.ownerMemberId}，但通知活跃会话失败：${cause instanceof Error ? cause.message : String(cause)}`);
        });
      } else {
        setError(`任务已重派给 ${task.ownerMemberId}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const createTask = (runId: string) => {
    if (!draft) return;
    try {
      const run = expertTeamRegistry.listRuns().find((entry) => entry.id === runId);
      if (!run) throw new Error("找不到当前会话拥有的团队运行 runId");
      const task = expertTeamRegistry.createTask(runId, {
        title: taskTitle,
        description: taskDescription,
        ownerMemberId: taskOwnerMemberId,
        ...(taskBlockedBy.length ? { blockedBy: taskBlockedBy } : {}),
      });
      closeTaskForm();
      const ownerMemberId = task.ownerMemberId;
      if (!ownerMemberId) {
        setError("追加结果缺少负责人");
        return;
      }
      if (run.sessionId) {
        void notifyExpertTeamTaskAssignment({
          parentSessionId: run.sessionId,
          taskId: task.id,
          taskTitle: task.title,
          ownerMemberId,
          reason: "created",
        }).then((notification) => {
          setError(
            notification === "notified"
              ? `已追加团队任务 ${task.id}，并已通知活跃后台会话。`
              : `已追加团队任务 ${task.id}，将由负责人的下次派遣消费。`,
          );
        }).catch((cause: unknown) => {
          setError(`已追加团队任务 ${task.id}，但通知活跃会话失败：${cause instanceof Error ? cause.message : String(cause)}`);
        });
      } else {
        setError(`已追加团队任务 ${task.id}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const workflows = draft?.workflows ?? [];

  return createPortal((
    <>
      <div className="expert-team-manager-backdrop" onClick={onClose} />
      <section className="omni-dialog expert-team-manager" role="dialog" aria-modal="true" aria-labelledby="expert-team-manager-title">
        <header className="expert-team-manager__header">
          <div>
            <h2 id="expert-team-manager-title">专家团</h2>
          </div>
          <button type="button" className="omni-dialog__close" onClick={onClose} aria-label="关闭"><X size={18} /></button>
        </header>

        <div className="expert-team-manager__body">
          <aside className="expert-team-manager__list" aria-label={draftMode ? "专家团草稿" : "已配置专家团"}>
            <button type="button" className="expert-team-manager__new" onClick={startCreate}><Plus size={15} /> 新建专家团</button>
            {(draftMode ? teamDrafts.teams.map((entry) => entry.team) : teams).map((team) => (
              <button key={team.id} type="button" className={`expert-team-manager__row${draft?.id === team.id ? " is-active" : ""}`} onClick={() => startEdit(team)}>
                <strong>{team.name || "未命名专家团"}</strong>
                <span>{team.members.length} 位成员</span>
              </button>
            ))}
                {(draftMode ? teamDrafts.teams.length : teams.length) === 0 && <p className="expert-team-manager__empty">{draftMode ? "暂无专家团草稿。" : "创建专家团后，可为成员设定明确分工。"}</p>}
          </aside>

          <div className="expert-team-manager__editor">
            {draft ? (
              <>
                <label className="expert-team-manager__field">名称<input value={draft.name} maxLength={40} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="例如：产品发布评审组" /></label>
                <label className="expert-team-manager__field">团队目标<textarea value={draft.description} rows={2} onChange={(event) => setDraft({ ...draft, description: event.target.value })} placeholder="描述团队要共同完成的目标" /></label>
                <label className="expert-team-manager__field">主理人职责<textarea value={draft.leadInstruction ?? ""} rows={3} onChange={(event) => setDraft({ ...draft, leadInstruction: event.target.value })} placeholder="描述何时直接回答、何时选择协作场景，以及如何核对成员结论并处理分歧" /></label>

                <div className="expert-team-manager__section-head"><strong>专家成员与职责</strong><span>{draft.members.length}/5</span></div>
                <div className="expert-team-manager__members">
                  {draft.members.map((member) => {
                    const capability = getExpertCapabilityLabel(pluginRegistry.getManifest(member.expertId), member.name);
                    return (
                      <div className="expert-team-manager__member" key={member.id}>
                        <div>
                          <strong>{capability}</strong>
                          {member.name && member.name !== capability && <small>昵称：{member.name}</small>}
                          <span>团队分工：{member.role || "未设置"}</span>
                        </div>
                        <button type="button" title={`移除 ${member.name}`} aria-label={`移除 ${member.name}`} onClick={() => setDraft({
                          ...draft,
                          members: draft.members.filter((item) => item.id !== member.id),
                          workflows: (draft.workflows ?? []).map((workflow) => ({
                            ...workflow,
                            phases: workflow.phases.map((phase) => ({
                              ...phase,
                              assignments: phase.assignments.filter((assignment) => assignment.memberId !== member.id),
                            })),
                          })),
                        })}><X size={15} /></button>
                      </div>
                    );
                  })}
                  {draft.members.length === 0 && <p className="expert-team-manager__empty">至少添加两位不同专家，并为每位专家指定本团队中的职责。</p>}
                  {draft.members.length === 1 && <p className="expert-team-manager__empty">{canKeepLegacySingleMember ? "这是旧版单成员团队；可继续维护，或添加一位不同专家升级为团队协作。" : "还需添加一位不同专家，专家团至少由两位专家组成。"}</p>}
                </div>

                {draft.members.length < 5 && (
                  <div className="expert-team-manager__add-member">
                    <select aria-label="选择成员专家" value={memberExpertId} onChange={(event) => setMemberExpertId(event.target.value)}>
                      <option value="">选择专家</option>
                      {experts.filter((expert) => !draft.members.some((member) => member.expertId === expert.id)).map((expert) => <option key={expert.id} value={expert.id}>{getExpertCapabilityLabel(expert, expert.name)}（{expert.name}）</option>)}
                    </select>
                    <input aria-label="成员分工" value={memberRole} onChange={(event) => setMemberRole(event.target.value)} placeholder="职责，例如：核对数据与证据" onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addMember(); } }} />
                    <button type="button" title="添加成员" aria-label="添加成员" disabled={!memberExpertId || !memberRole.trim()} onClick={addMember}><Plus size={16} /></button>
                  </div>
                )}

                <div className="expert-team-manager__section-head">
                  <strong>可复用协作场景</strong>
                  <button type="button" className="expert-team-manager__inline-action" onClick={() => setDraft({ ...draft, workflows: [...workflows, blankWorkflow(workflows.length)] })}><Plus size={13} /> 添加场景</button>
                </div>
                {workflows.map((workflow) => (
                  <section className="expert-team-manager__workflow" key={workflow.id}>
                    <div className="expert-team-manager__workflow-header">
                      <input aria-label="协作场景名称" value={workflow.name} onChange={(event) => updateWorkflow(workflow.id, (entry) => ({ ...entry, name: event.target.value }))} placeholder="场景名称，例如：发布风险评估" />
                      <button type="button" className="expert-team-manager__workflow-remove" title="删除场景" aria-label="删除场景" onClick={() => setDraft({ ...draft, workflows: workflows.filter((entry) => entry.id !== workflow.id) })}><X size={14} /></button>
                    </div>
                    <input aria-label="场景触发条件" value={workflow.triggers.join("、")} onChange={(event) => updateWorkflow(workflow.id, (entry) => ({ ...entry, triggers: [...new Set(event.target.value.split(/[、,，\n]/).map((value) => value.trim()).filter(Boolean))] }))} placeholder="适用问法或触发条件，用顿号分隔" />
                    <textarea aria-label="场景目标" value={workflow.description} rows={2} onChange={(event) => updateWorkflow(workflow.id, (entry) => ({ ...entry, description: event.target.value }))} placeholder="这个场景要解决什么问题、交付什么结果？" />
                    <div className="expert-team-manager__phases">
                      {workflow.phases.map((phase, phaseIndex) => (
                        <article className="expert-team-manager__phase" key={phase.id}>
                          <div className="expert-team-manager__phase-heading"><strong>{phaseIndex + 1}. 阶段</strong><button type="button" aria-label="删除阶段" title="删除阶段" onClick={() => updateWorkflow(workflow.id, (entry) => ({ ...entry, phases: entry.phases.filter((item) => item.id !== phase.id).map((item) => ({ ...item, dependsOn: item.dependsOn.filter((id) => id !== phase.id) })) }))}><X size={13} /></button></div>
                          <input aria-label="阶段名称" value={phase.name} onChange={(event) => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, name: event.target.value }))} placeholder="阶段名称" />
                          <input aria-label="阶段说明" value={phase.description} onChange={(event) => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, description: event.target.value }))} placeholder="阶段目标和交付" />
                          {workflow.phases.length > 1 && <div className="expert-team-manager__dependencies"><span>依赖阶段</span>{workflow.phases.filter((item) => item.id !== phase.id).map((item) => <label key={item.id}><input type="checkbox" checked={phase.dependsOn.includes(item.id)} onChange={(event) => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, dependsOn: event.target.checked ? [...entry.dependsOn, item.id] : entry.dependsOn.filter((id) => id !== item.id) }))} />{item.name || "未命名阶段"}</label>)}</div>}
                          <div className="expert-team-manager__assignments">
                            {phase.assignments.map((assignment, assignmentIndex) => (
                              <div className="expert-team-manager__assignment" key={`${phase.id}-${assignmentIndex}`}>
                                <select aria-label="场景成员" value={assignment.memberId} onChange={(event) => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, assignments: entry.assignments.map((item, index) => index === assignmentIndex ? { ...item, memberId: event.target.value } : item) }))}>
                                  <option value="">选择专家成员</option>{draft.members.map((member) => <option key={member.id} value={member.id}>{getExpertCapabilityLabel(pluginRegistry.getManifest(member.expertId), member.name)}（{member.name}）</option>)}
                                </select>
                                <input aria-label="场景成员任务" value={assignment.instruction} onChange={(event) => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, assignments: entry.assignments.map((item, index) => index === assignmentIndex ? { ...item, instruction: event.target.value } : item) }))} placeholder="该成员在此阶段的具体任务" />
                                <button type="button" aria-label="移除成员分工" title="移除成员分工" onClick={() => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, assignments: entry.assignments.filter((_, index) => index !== assignmentIndex) }))}><X size={13} /></button>
                              </div>
                            ))}
                            <button type="button" className="expert-team-manager__inline-action" disabled={draft.members.length === 0} onClick={() => updatePhase(workflow.id, phase.id, (entry) => ({ ...entry, assignments: [...entry.assignments, { memberId: draft.members[0]?.id ?? "", instruction: "" }] }))}><Plus size={12} /> 指定成员</button>
                          </div>
                        </article>
                      ))}
                    </div>
                    <button type="button" className="expert-team-manager__inline-action" onClick={() => updateWorkflow(workflow.id, (entry) => ({ ...entry, phases: [...entry.phases, blankPhase(entry.phases.length)] }))}><Plus size={12} /> 添加阶段</button>
                  </section>
                ))}

                {error && <p className="expert-team-manager__error" role="alert">{error}</p>}
                <footer className="expert-team-manager__actions">
                  {(draftMode ? teamDrafts.teams.some((entry) => entry.team.id === draft.id) : teams.some((team) => team.id === draft.id)) && <button type="button" className="expert-team-manager__delete" onClick={() => remove(draft)}><Trash2 size={14} /> 删除</button>}
                  <button type="button" className="expert-team-manager__save" disabled={!draft.name.trim() || (draft.members.length < 2 && !canKeepLegacySingleMember)} onClick={save}><Save size={14} /> {draftMode ? "保存草稿" : "保存专家团"}</button>
                </footer>

                {teamRuns.length > 0 && (
                  <section className="expert-team-manager__history" aria-label="专家团协作记录">
                    <div className="expert-team-manager__section-head"><strong>协作记录</strong><span>{teamRuns.length} 次运行</span></div>
                    {teamRuns.map((run) => {
                      const tasks = projectTeamTasks(run.events);
                      const messages = projectTeamMessages(run.events);
                      const canStop = run.status === "provisioning" || run.status === "running";
                      return (
                        <details className="expert-team-manager__run" key={run.id}>
                          <summary>
                            <span className={`expert-team-manager__run-state expert-team-manager__run-state--${run.status}`} />
                            <span>{new Date(run.createdAt).toLocaleString()}</span>
                            <strong>{run.status === "completed" ? "已完成" : run.status === "failed" ? "失败" : run.status === "interrupted" ? "已中断" : "进行中"}</strong>
                            {canStop && (
                              <button
                                type="button"
                                className="expert-team-manager__stop"
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  expertTeamRegistry.requestStopRun(run.id);
                                }}
                              >
                                停止协作
                              </button>
                            )}
                          </summary>
                          <div className="expert-team-manager__run-content">
                            <div className="expert-team-manager__run-group">
                              <div className="expert-team-manager__run-label"><ListTodo size={13} /> 任务板</div>
                              {run.status === "running" && taskFormRunId !== run.id && (
                                <button type="button" className="expert-team-manager__inline-action" onClick={() => openTaskForm(run.id)}>
                                  <Plus size={12} /> 追加任务
                                </button>
                              )}
                              {run.status === "running" && taskFormRunId === run.id && (
                                <form
                                  className="expert-team-manager__task-form"
                                  aria-label="追加团队任务"
                                  onSubmit={(event) => {
                                    event.preventDefault();
                                    createTask(run.id);
                                  }}
                                >
                                  <input
                                    aria-label="动态任务标题"
                                    value={taskTitle}
                                    onChange={(event) => setTaskTitle(event.target.value)}
                                    placeholder="任务标题"
                                  />
                                  <textarea
                                    aria-label="动态任务说明"
                                    value={taskDescription}
                                    onChange={(event) => setTaskDescription(event.target.value)}
                                    placeholder="任务说明、期望交付和核对标准"
                                  />
                                  <select
                                    aria-label="动态任务负责人"
                                    value={taskOwnerMemberId}
                                    onChange={(event) => setTaskOwnerMemberId(event.target.value)}
                                  >
                                    <option value="">选择负责人</option>
                                    {draft.members.map((member) => (
                                      <option key={member.id} value={member.id}>{member.name || member.id}</option>
                                    ))}
                                  </select>
                                  {tasks.length > 0 && (
                                    <div className="expert-team-manager__task-dependencies" aria-label="动态任务依赖">
                                      {tasks.map((task) => (
                                        <label key={task.id}>
                                          <input
                                            type="checkbox"
                                            checked={taskBlockedBy.includes(task.id)}
                                            onChange={(event) => setTaskBlockedBy(event.target.checked
                                              ? [...taskBlockedBy, task.id]
                                              : taskBlockedBy.filter((id) => id !== task.id))}
                                          />
                                          {task.title}
                                        </label>
                                      ))}
                                    </div>
                                  )}
                                  <div className="expert-team-manager__task-form-actions">
                                    <button type="button" onClick={closeTaskForm}>取消</button>
                                    <button type="submit" disabled={!taskTitle.trim() || !taskDescription.trim() || !taskOwnerMemberId}>追加</button>
                                  </div>
                                </form>
                              )}
                              {tasks.length > 0 ? tasks.map((task) => (
                                <div className="expert-team-manager__run-task" key={task.id}>
                                  <div className="expert-team-manager__run-task-main">
                                    <span>{task.title}</span>
                                    <small>
                                      {task.claimedBy && `已认领 · ${task.claimedBy} · `}
                                      {task.status === "completed" ? "已完成" : task.status === "in_progress" ? "进行中" : task.status === "blocked" ? "受阻" : "待处理"}
                                    </small>
                                  </div>
                                  {run.status === "running" && task.status !== "completed" && task.id !== reassignTaskId && (
                                    <button
                                      type="button"
                                      className="expert-team-manager__inline-action"
                                      onClick={() => openReassignForm(task)}
                                    >
                                      重派
                                    </button>
                                  )}
                                  {run.status === "running" && task.id === reassignTaskId && (
                                    <form
                                      className="expert-team-manager__reassign-form"
                                      aria-label="重派团队任务"
                                      onSubmit={(event) => {
                                        event.preventDefault();
                                        reassignTask(run.id, task.id);
                                      }}
                                    >
                                      <select
                                        aria-label="重派负责人"
                                        value={reassignOwnerMemberId}
                                        onChange={(event) => setReassignOwnerMemberId(event.target.value)}
                                      >
                                        <option value="">选择新负责人</option>
                                        {draft.members.filter((member) => member.id !== task.ownerMemberId).map((member) => (
                                          <option key={member.id} value={member.id}>{member.name || member.id}</option>
                                        ))}
                                      </select>
                                      <input
                                        aria-label="重派原因"
                                        value={reassignReason}
                                        onChange={(event) => setReassignReason(event.target.value)}
                                        placeholder="重派原因（可选）"
                                      />
                                      <div className="expert-team-manager__task-form-actions">
                                        <button type="button" onClick={closeReassignForm}>取消</button>
                                        <button type="submit" disabled={!reassignOwnerMemberId}>重派</button>
                                      </div>
                                    </form>
                                  )}
                                </div>
                              )) : <p className="expert-team-manager__empty">运行未生成任务状态。</p>}
                            </div>
                            <div className="expert-team-manager__run-group">
                              <div className="expert-team-manager__run-label"><MessageSquareText size={13} /> 成员汇报</div>
                              {messages.length > 0 ? messages.map((message) => {
                                const member = draft.members.find((entry) => entry.id === message.fromMemberId);
                                const manifest = member ? pluginRegistry.getManifest(member.expertId) : undefined;
                                return <article className="expert-team-manager__report" key={message.id}><strong>{getExpertCapabilityLabel(manifest, member?.name ?? "团队成员")}</strong>{member?.name && member.name !== getExpertCapabilityLabel(manifest, member.name) && <small>昵称：{member.name}</small>}<p>{message.content}</p></article>;
                              }) : <p className="expert-team-manager__empty">暂无成员汇报。</p>}
                            </div>
                          </div>
                        </details>
                      );
                    })}
                  </section>
                )}
              </>
            ) : (
              <div className="expert-team-manager__welcome"><UsersRound size={24} /><strong>按目标组合专家</strong><span>主模型负责理解需求与汇总；至少两位不同专家按各自职责协作。</span></div>
            )}
            {experts.length === 0 && <p className="expert-team-manager__error">请先创建并启用专家档案，再配置团队成员。</p>}
          </div>
        </div>
      </section>
    </>
  ), document.body);
}
