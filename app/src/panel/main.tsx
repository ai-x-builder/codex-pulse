import { createRoot } from 'react-dom/client'
import { codexMessages } from './adapters/codex'
import { Panel } from './components/Panel'
import './styles/panel.css'

const root = createRoot(document.getElementById('root')!)
root.render(<Panel messages={codexMessages} onDispose={() => root.unmount()} />)
