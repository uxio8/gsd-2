import { homedir } from 'os'
import { join } from 'path'

export const appRoot = join(homedir(), '.gsd')
export const agentDir = join(appRoot, 'agent')
export const sessionsDir = join(appRoot, 'sessions')
export const authFilePath = process.env.GSD_AUTH_FILE_PATH?.trim() || join(agentDir, 'auth.json')
