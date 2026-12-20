import { registerApp } from 'nitro-ui-renderer'
import { App } from './App'
import { registerRaptor } from './platform/raptor'
import { installBinaryGlobals } from './platform/files'

installBinaryGlobals()
registerRaptor()
registerApp(App)
