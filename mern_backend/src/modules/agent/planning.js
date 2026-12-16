import { github } from '../auth/github.js';
import { loadGithubToken } from '../auth/tokens.js';
import { listProjects } from '../projects/repository.js';
import { listServices } from '../services/repository.js';
import { parseRepository } from '../../integrations/core/shared/repository.js';
import { projectIdOf, projectNameOf, resolveServiceRef, serviceIdOf, serviceNameOf } from './ops.js';

export function findCanvasProject(projects, ref) {
  return projects.find((project) => projectIdOf(project) === ref)
    ?? projects.find((project) => projectNameOf(project) === ref);
}

/** Ground deployment previews in the same owned canvas and GitHub account used to execute them. */
export async function verifyDeploymentPlan({ ops, projectId, userId }, {
  projectsFor = listProjects, servicesFor = listServices, githubToken = loadGithubToken, getBranch = github.branch,
} = {}) {
  const errors = [];
  let projects;
  let token;
  const serviceLists = new Map();
  const stagedProject = ops.find((op) => op.op === 'create_project');

  const scopeFor = async (op) => {
    if (!op.project) return stagedProject ? null : projectId;
    projects ??= await projectsFor(userId);
    const project = findCanvasProject(projects, op.project);
    if (!project) throw new Error(`No owned project matches “${op.project}”.`);
    return projectIdOf(project);
  };

  const verified = [];
  for (const op of ops) {
    if (op.op !== 'deploy') {
      verified.push(op);
      continue;
    }

    try {
      const scope = await scopeFor(op);
      if (!scope && !stagedProject) throw new Error('Select a project before proposing deployment.');
      if (scope && !serviceLists.has(scope)) serviceLists.set(scope, await servicesFor(userId, scope));
      const services = serviceLists.get(scope) ?? [];
      const existing = resolveServiceRef(services, op.service);
      let draft;
      let updateBranch;
      for (const other of ops) {
        if (other.op === 'add_node' && other.name === op.service && await scopeFor(other) === scope) {
          draft = other;
        }
        if (other.op === 'update_service' && other.patch.branch
          && [op.service, serviceIdOf(existing), serviceNameOf(existing)].includes(other.service)
          && await scopeFor(other) === scope) {
          updateBranch = other.patch.branch;
        }
      }
      if (!existing && !draft) {
        const names = services.map(serviceNameOf).join(', ');
        throw new Error(`No service named or id’d “${op.service}” in the project. ${names ? `Available services are ${names}.` : 'The project has no services.'}`);
      }
      const service = existing ?? draft;
      if (service.serviceType === 'database' || service.serviceType === 'resource') {
        throw new Error(`“${op.service}” uses resource provisioning instead of code deployment.`);
      }
      let repository = service.repository ?? (scope === null ? stagedProject?.githubUrl : null);
      if (!repository && scope) {
        projects ??= await projectsFor(userId);
        repository = findCanvasProject(projects, scope)?.githubUrl;
      }
      const { owner, repo, fullName } = parseRepository(repository);
      const branch = op.branch || updateBranch || service.branch || 'main';
      token ??= await githubToken(userId);
      try {
        await getBranch(token, owner, repo, branch);
      } catch (error) {
        if (error.status === 404) {
          throw new Error(`Could not verify branch “${branch}” in ${fullName}. Check the branch and GitHub access before proposing this deployment.`);
        }
        throw error;
      }
      verified.push({ ...op, branch });
    } catch (error) {
      errors.push(`Deployment of “${op.service}”: ${error.message}`);
    }
  }
  return { ops: verified, errors };
}
