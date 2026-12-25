import { describe, expect, it } from 'vitest';
import { roleAssignments, user, type Principal } from '../src/index.js';
import { useHarness } from './support/harness.js';
import { VAULT, auditor, orgAdmin, organisation, project, tables, tasks, vault, vaults } from './support/schema.js';
import { read } from './support/queries.js';

const alice = user('alice');
const bob = user('bob');
const carol = user('carol');
const hour = 60 * 60 * 1000;

describe('inspection agrees with enforcement', () => {
  const harness = useHarness();

  it('for every principal, project, and action', async () => {
    const h = harness();
    await h.secured.access.at(organisation('acme')).grant({ principal: alice, role: orgAdmin });
    await h.secured.access.at(project('gemini')).grant({ principal: bob, role: tasks.$access.roles.editor });
    await h.secured.access.root().grant({ principal: carol, role: auditor });
    await h.secured.access
      .at(project('zeus'))
      .grant({ principal: carol, role: tasks.$access.roles.owner, expiresAt: new Date(Date.now() - hour) });

    const projectsWithTasks: [string, string][] = [
      ['apollo', 'apollo-1'],
      ['zeus', 'zeus-1'],
      ['gemini', 'gemini-1']
    ];
    for (const who of [alice, bob, carol, user('nobody')] satisfies Principal[]) {
      const readable = (await read(h, who, tasks)).map(row => row.id);
      for (const [id, task] of projectsWithTasks) {
        const report = await h.secured.access.inspect({ principal: who, resource: tasks, scope: project(id) });
        expect(report.permissions['read']?.allowed, `${who.id} reads ${id}`).toBe(readable.includes(task));
      }
    }
  });
});

describe('inspection', () => {
  const harness = useHarness();

  it('reports inactive grants without counting them', async () => {
    const h = harness();
    await h.secured.access
      .at(project('apollo'))
      .grant({ principal: alice, role: tasks.$access.roles.owner, expiresAt: new Date(Date.now() - hour) });
    const report = await h.secured.access.inspect({ principal: alice, resource: tasks, scope: project('apollo') });
    expect(report.roles.map(role => role.status)).toEqual(['expired']);
    expect(Object.values(report.permissions).some(permission => permission.allowed)).toBe(false);
  });

  it('marks grants from ancestor scopes as inherited', async () => {
    const h = harness();
    await h.secured.access.at(organisation('acme')).grant({ principal: alice, role: orgAdmin });
    await h.secured.access.at(project('apollo')).grant({ principal: alice, role: tasks.$access.roles.viewer });
    const report = await h.secured.access.inspect({ principal: alice, resource: tasks, scope: project('apollo') });
    expect(report.roles.map(role => [role.role, role.inherited]).sort()).toEqual([
      ['orgAdmin', true],
      ['viewer', false]
    ]);
  });

  it('resolves a differently written scope ID to the same row', async () => {
    const h = harness();
    await h.secured.access.at(vault(VAULT)).grant({ principal: alice, role: vaults.$access.roles.keeper });
    const report = await h.secured.access.inspect({
      principal: alice,
      resource: vaults,
      scope: vault(VAULT.toUpperCase())
    });
    expect(report.permissions['read']?.allowed).toBe(true);
    expect(report.roles.map(role => role.inherited)).toEqual([false]);
  });

  it('lists each principal with effective permissions at a scope', async () => {
    const h = harness();
    await h.secured.access.at(organisation('acme')).grant({ principal: alice, role: orgAdmin });
    await h.secured.access.at(project('apollo')).grant({ principal: bob, role: tasks.$access.roles.viewer });
    await h.secured.access.at(project('zeus')).grant({ principal: carol, role: tasks.$access.roles.owner });
    const rows = await h.secured.access.inspectQuery({ resource: tasks, scope: project('apollo') });
    expect(rows.map(row => [row.principalId, row.permissions]).sort()).toEqual([
      ['alice', ['assign', 'read', 'remove', 'write']],
      ['bob', ['read']]
    ]);
  });

  it('lists everything one principal may do at a scope, application-checked actions included', async () => {
    const h = harness();
    await h.secured.access.at(organisation('acme')).grant({ principal: alice, role: orgAdmin });
    await h.secured.access.at(project('apollo')).grant({ principal: bob, role: tasks.$access.roles.viewer });
    const expiresAt = new Date(Date.now() + hour);
    await h.secured.access.at(project('apollo')).grant({ principal: bob, role: tasks.$access.roles.editor, expiresAt });

    const admin = await h.secured.access.permissionsAt({ principal: alice, scope: project('apollo') });
    expect(admin.permissions).toEqual({
      projects: ['create', 'read', 'remove', 'write'],
      tasks: ['assign', 'read', 'remove', 'write']
    });
    expect(admin.changesAt).toBeNull();

    const editor = await h.secured.access.permissionsAt({ principal: bob, scope: project('apollo') });
    expect(editor.permissions).toEqual({ tasks: ['read', 'write'] });
    expect(editor.changesAt?.getTime()).toBe(expiresAt.getTime());
    // Each permission agrees with what inspect decides for the same resource.
    const report = await h.secured.access.inspect({ principal: bob, resource: tasks, scope: project('apollo') });
    const allowed = Object.keys(report.permissions).filter(action => report.permissions[action]?.allowed);
    expect(allowed.sort()).toEqual(editor.permissions['tasks']);

    const elsewhere = await h.secured.access.permissionsAt({ principal: bob, scope: project('zeus') });
    expect(elsewhere.permissions).toEqual({});
  });

  it('answers for every resource at once what inspect answers for each, for every role', async () => {
    const h = harness();
    const now = new Date();
    h.setNow(now);
    const later = new Date(now.getTime() + hour);
    const earlier = new Date(now.getTime() - hour);
    const windows = [
      { startsAt: null, expiresAt: null },
      { startsAt: null, expiresAt: earlier },
      { startsAt: later, expiresAt: null },
      { startsAt: earlier, expiresAt: later },
      { startsAt: now, expiresAt: null },
      { startsAt: null, expiresAt: now }
    ];
    const places = [
      { scopeName: 'global', scopeId: '' },
      { scopeName: 'organisation', scopeId: 'acme' },
      { scopeName: 'project', scopeId: 'apollo' }
    ];
    const catalog = h.secured.access.catalog();
    const roles = [...catalog.sharedRoles, ...catalog.resources.flatMap(resource => resource.roles)];
    // One principal for each role, place and window, including places the role can't be assigned at.
    const grants = roles.flatMap(role =>
      places.flatMap(place =>
        windows.map((window, index) => ({
          principalKind: 'user',
          principalId: `${role.id} at ${place.scopeName} in window ${index}`,
          resource: role.resource,
          role: role.name,
          ...place,
          ...window
        }))
      )
    );
    await h.raw.insert(roleAssignments).values(grants);

    const scope = project('apollo');
    const bound = new Set(catalog.resources.filter(resource => resource.scopes.includes('project')).map(r => r.name));
    const resources = [tables.projects, tables.tasks, tables.transfers];
    expect(resources.map(resource => resource.$access.name).sort()).toEqual([...bound].sort());
    for (const { principalId } of grants) {
      // Build the answer from inspect, one resource at a time: the allowed actions, and the soonest an active grant
      // expires or a pending one starts. Then permissionsAt must give the same.
      const who = user(principalId);
      const permissions: Record<string, string[]> = {};
      const changes: number[] = [];
      for (const resource of resources) {
        // Expired grants are reported too, but time changes nothing about them.
        const report = await h.secured.access.inspect({ principal: who, resource, scope });
        const allowed = Object.entries(report.permissions).filter(([, decision]) => decision.allowed);
        if (allowed.length) permissions[report.resource] = allowed.map(([action]) => action).sort();
        for (const role of report.roles) {
          const change = role.active ? role.expiresAt : role.status === 'pending' ? role.startsAt : null;
          if (change) changes.push(change.getTime());
        }
      }
      const answer = await h.secured.access.permissionsAt({ principal: who, scope });
      expect(answer.permissions, principalId).toEqual(permissions);
      expect(answer.changesAt?.getTime(), principalId).toBe(changes.length ? Math.min(...changes) : undefined);
    }
  });
});
