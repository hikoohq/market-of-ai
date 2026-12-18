import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { MarketPreviewPackage } from '@hikoo-plugins/system-shared';
import { describePackage } from './market-package-view.js';
import { templatePublicationForm } from './market-template-publication.js';

function makePkg(partial: Partial<MarketPreviewPackage> & Pick<MarketPreviewPackage, 'id' | 'type' | 'name'>): MarketPreviewPackage {
  return {
    version: '1.0.0',
    commit: 'a'.repeat(40),
    content_sha256: 'b'.repeat(64),
    dependency_lock: [],
    targets: [],
    ...partial,
  };
}

test('describePackage resolves {identity} placeholders for group_template members and secretary_template', () => {
  const saintess = makePkg({ id: 'identity-templates/saintess', type: 'identity_template', name: '大圣女' });
  const neko = makePkg({ id: 'identity-templates/neko', type: 'identity_template', name: '猫猫' });
  const groupPkg = makePkg({ id: 'group-templates/demo', type: 'group_template', name: '演示项目组' });

  describePackage(
    groupPkg,
    {
      leadMemberId: 'arch',
      members: [
        { id: 'arch', name: '架构', overrideName: '架构{identity}', identity: 'saintess', role: '架构师' },
        { id: 'lead', name: '项目组负责{identity}', identity: 'whale-high', identityHint: { name: '中肥鱼' } },
        { id: 'judge-a', name: '常识裁判{identity} A', identity: 'unknown-id' },
        { id: 'static', name: '固定岗位', identity: 'neko' },
      ],
    },
    [saintess, neko, groupPkg],
    {},
  );

  assert.deepEqual(
    groupPkg.groupSource?.members.map(m => [m.id, m.resolvedName]),
    [
      ['arch', '架构大圣女'],
      ['lead', '项目组负责中肥鱼'],
      ['judge-a', '常识裁判 A'],
      ['static', '固定岗位'],
    ],
  );

  const secPkg = makePkg({ id: 'secretary-templates/neko-secretary', type: 'secretary_template', name: '秘书' });
  describePackage(
    secPkg,
    { name: '秘书{identity}', identity: 'neko', soul: '严谨', memory: '' },
    [neko, secPkg],
    {},
  );
  assert.equal(secPkg.secretarySource?.resolvedName, '秘书猫猫');
});

test('publication forms withhold execution permissions while market previews retain released recommendations', () => {
  const metadata = { slug: 'review-team', name: 'Review team', summary: 'Reviews changes', license: 'MIT', categories: [] };
  const lead = { id: 'lead', name: 'Lead', role: 'Review', identity: 'auditor' };
  const group = { ...metadata, type: 'group_template', fields: { tags: [], leadMemberId: lead.id, rules: '', members: [lead] } };
  const secretary = { ...metadata, type: 'secretary_template', fields: { tags: [], identity: 'auditor', bio: '', soul: '', memory: '',
    recommendedGovernance: { approvalMode: 'manual' } } };
  assert.equal(templatePublicationForm.safeParse(group).success, true);
  assert.equal(templatePublicationForm.safeParse(secretary).success, true);
  const groupFields = { ...group.fields, members: [{ ...lead, permissionMode: 'read-only' }] };
  const secretaryFields = { ...secretary.fields, recommendedGovernance: { ...secretary.fields.recommendedGovernance, permissionMode: 'edits' } };
  assert.equal(templatePublicationForm.safeParse({ ...group, fields: groupFields }).success, false);
  assert.equal(templatePublicationForm.safeParse({ ...secretary, fields: secretaryFields }).success, false);
  const groupPkg = makePkg({ id: 'group-templates/review-team', type: 'group_template', name: group.name });
  const secretaryPkg = makePkg({ id: 'secretary-templates/reviewer', type: 'secretary_template', name: secretary.name });
  describePackage(groupPkg, groupFields, [], {});
  describePackage(secretaryPkg, secretaryFields, [], {});
  assert.equal(groupPkg.groupSource?.members[0].permissionMode, 'read-only');
  assert.equal(secretaryPkg.secretarySource?.recommendedGovernance?.permissionMode, 'edits');
});
