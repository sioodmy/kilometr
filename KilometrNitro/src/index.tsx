import { registerApp } from 'nitro-ui-renderer'
import { App } from './App'
import { registerRaptor } from './platform/raptor'
import { registerWilgaTts } from './platform/wilgaTts'
import { installBinaryGlobals } from './platform/files'

installBinaryGlobals()
registerRaptor()
registerWilgaTts()
registerApp(App)
