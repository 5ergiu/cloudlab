import { network as exampleNetwork } from '../contract.json'
import { deploymentLabelPrefix, type Settings } from './settings.js'

export function bindArgoBootstrap(template: string, settings: Settings): string {
  const local = settings.deployment
  if (!local) return template
  return template
    .replace('cloudlab.example.invalid/owner', `${deploymentLabelPrefix(settings)}/owner`)
    .replace('10.42.0.10/32', local.proxyCidrs[0])
    .replace('10.42.1.20/32', local.proxyCidrs[1])
    .replace(exampleNetwork.publicSubnet, local.network.publicSubnet)
}
