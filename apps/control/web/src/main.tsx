import { createRoot } from 'react-dom/client'
import App from './App'
import './index.css'

if (!document.documentElement.classList.contains('dark')) document.querySelector('meta[name=theme-color]')?.setAttribute('content', '#ffffff')
createRoot(document.getElementById('root')!).render(<App />)
