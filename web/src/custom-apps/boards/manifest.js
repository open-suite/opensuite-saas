import { Kanban } from 'lucide-preact'

export default {
  slug: 'boards',
  name: 'Boards',
  description: 'Kanban boards for tracking tasks and projects across your team.',
  icon: Kanban,
  tabs: [
    { id: 'board', label: 'Board' },
    { id: 'backlog', label: 'Backlog' },
    { id: 'archive', label: 'Archive' },
  ],
  load: () => import('./index.jsx'),
}
