import * as oci from '@pulumi/oci'
import * as pulumi from '@pulumi/pulumi'
import { quotaStatements } from '../shared/safety.js'
import type { Settings } from '../shared/settings.js'

export function createGuardrails(settings: Settings, provider: oci.Provider) {
  const options = { provider, protect: true }
  const compartment = new oci.identity.Compartment(
    'cloudlab',
    {
      compartmentId: settings.oci.tenancyOcid,
      name: 'cloudlab',
      description: 'Bounded personal OKE Basic cloudlab',
      enableDelete: false,
    },
    options,
  )
  const quotas = new oci.limits.Quota(
    'cloudlab-envelope',
    {
      compartmentId: settings.oci.tenancyOcid,
      name: 'cloudlab-envelope',
      description: 'Tenancy-wide approved envelope, one Frankfurt AD, no paid fallback',
      statements: quotaStatements(settings),
    },
    options,
  )
  const operatorPolicy = new oci.identity.Policy(
    'cloudlab-operator',
    {
      compartmentId: settings.oci.tenancyOcid,
      name: 'cloudlab-operator',
      description: 'Operational resource management without IAM/quota administration',
      statements: ['cluster-family', 'instance-family', 'volume-family', 'virtual-network-family']
        .map((family) =>
          compartment.id.apply(
            (id) =>
              `Allow group id ${settings.oci.operatorGroupOcid} to manage ${family} in compartment id ${id}`,
          ),
        )
        .concat([
          pulumi.interpolate`Allow group id ${settings.oci.operatorGroupOcid} to inspect compartments in tenancy`,
        ]),
    },
    options,
  )
  const servicePolicy = new oci.identity.Policy(
    'cloudlab-oke-network',
    {
      compartmentId: settings.oci.tenancyOcid,
      name: 'cloudlab-oke-network',
      description: 'OKE endpoint address management in the cloudlab compartment',
      statements: ['private-ips', 'public-ips'].map((resource) =>
        compartment.id.apply(
          (id) => `Allow service oke to manage ${resource} in compartment id ${id}`,
        ),
      ),
    },
    options,
  )
  const budget = new oci.budget.Budget(
    'cloudlab-cost-detection',
    {
      compartmentId: settings.oci.tenancyOcid,
      amount: 1,
      resetPeriod: 'MONTHLY',
      targetType: 'COMPARTMENT',
      targets: [settings.oci.tenancyOcid],
      displayName: 'cloudlab-cost-detection',
    },
    options,
  )
  const alert = new oci.budget.Rule(
    'cloudlab-first-cent',
    {
      budgetId: budget.id,
      type: 'ACTUAL',
      threshold: 0.01,
      thresholdType: 'ABSOLUTE',
      recipients: settings.oci.alertRecipient,
      description: 'Delayed detection only; this is not a monetary spending cap',
    },
    options,
  )
  return { compartment, quotas, operatorPolicy, servicePolicy, budget, alert }
}
