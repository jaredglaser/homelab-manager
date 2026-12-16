import { createFileRoute } from '@tanstack/react-router'
import PageTitle from '@/components/PageTitle'
import DockerHostsCard from '@/components/hosts/DockerHostsCard'
import ZfsNodesCard from '@/components/zfs-nodes/ZfsNodesCard'
import { ProxmoxConnectionsCard } from '@/components/proxmox/ProxmoxConnectionsCard'
import { useScrollToHash } from '@/hooks/useScrollToHash'

export const Route = createFileRoute('/hosts')({
  ssr: false,
  component: HostsPageContent,
})

function HostsPageContent() {
  useScrollToHash()
  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-y-auto">
      <PageTitle title="Hosts" />
      <DockerHostsCard />
      <ZfsNodesCard />
      <ProxmoxConnectionsCard />
    </div>
  )
}
