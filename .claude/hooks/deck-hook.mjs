#!/usr/bin/env node
// Agents Deck: hook do Claude Code. Lê o evento no stdin e manda um resumo curto para o Supabase.
// Nunca bloqueia o agente: qualquer erro é ignorado e o processo sai com 0.
// Não envia o texto dos seus prompts nem o conteúdo de arquivos. Comandos vão só com as 3 primeiras palavras.

import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, relative, join } from 'node:path'

const URL = process.env.DECK_URL || 'https://lvmqrcwyibfgpaevwwzp.supabase.co'
// Chave publicável do projeto (já é pública no site About). Sozinha, não dá acesso ao deck.
const ANON = process.env.DECK_ANON_KEY || 'sb_publishable_A5hHfyat-Bl7Or4GjZpK6w_xlStXywA'
const TIMEOUT_MS = 2500

function token() {
  if (process.env.DECK_INGEST_TOKEN) return process.env.DECK_INGEST_TOKEN
  const f = join(homedir(), '.config', 'agents-deck', 'ingest-token')
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : '' // vazio: na nuvem o proxy injeta o header
}

// Modo do repositório, em <repo>/.claude/deck.json: {"mode": "status"} manda só estado e contagem de tarefas,
// sem nomes de arquivos, comandos, textos de tarefas ou falas do agente (para repos de cliente).
function mode(root) {
  try { return JSON.parse(readFileSync(join(root, '.claude', 'deck.json'), 'utf8')).mode === 'status' ? 'status' : 'full' }
  catch { return 'full' }
}

const cut = (s, n = 140) => {
  if (!s) return null
  s = String(s).replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function describeTool(name, input = {}, root) {
  const p = input.file_path || input.notebook_path || input.path
  const rel = p ? relative(root, p) || p : ''
  switch (name) {
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `Editando ${rel}`
    case 'Write': return `Escrevendo ${rel}`
    case 'Read': return `Lendo ${rel}`
    case 'Bash': {
      const words = String(input.command || '').trim().split(/\s+/).slice(0, 3).join(' ')
      return `Rodando ${words.replace(/(token|key|secret|password)=\S+/gi, '$1=…')}`
    }
    case 'Grep': case 'Glob': return 'Buscando no código'
    case 'WebSearch': case 'WebFetch': return 'Pesquisando na web'
    case 'Task': case 'Agent': return 'Delegando a um subagente'
    case 'TodoWrite': return 'Atualizando tarefas'
    default: return name?.startsWith('mcp__') ? `Usando ${name.split('__')[1]}` : `Usando ${name}`
  }
}

function lastAssistantText(transcriptPath) {
  try {
    const lines = readFileSync(transcriptPath, 'utf8').trim().split('\n').slice(-60).reverse()
    for (const line of lines) {
      const m = JSON.parse(line)
      const msg = m.message || m
      if ((m.type === 'assistant' || msg.role === 'assistant') && Array.isArray(msg.content)) {
        const t = msg.content.filter(c => c.type === 'text').map(c => c.text).join(' ')
        if (t.trim()) return t
      }
    }
  } catch {}
  return null
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const h = JSON.parse(raw || '{}')
  const root = process.env.CLAUDE_PROJECT_DIR || h.cwd || process.cwd()
  const ev = h.hook_event_name
  const remoteId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID

  const body = {
    repo: basename(root),
    session_id: remoteId || h.session_id,
    event: ev,
    source: process.env.CLAUDE_CODE_REMOTE === 'true' ? 'cloud' : 'local',
    link: remoteId ? `https://claude.ai/code/${remoteId.replace(/^cse_/, 'session_')}` : null,
  }

  if (ev === 'PreToolUse') {
    if (h.tool_name === 'TodoWrite') return // a lista vem no PostToolUse
    body.tool = h.tool_name; body.kind = 'do'; body.summary = cut(describeTool(h.tool_name, h.tool_input, root))
  } else if (ev === 'PostToolUse') {
    if (h.tool_name !== 'TodoWrite') return // só a lista de tarefas interessa aqui
    const todos = h.tool_input?.todos || []
    body.tool = 'TodoWrite'
    body.tasks = todos.map(t => ({ t: cut(t.content || t.activeForm, 80), s: t.status }))
  } else if (ev === 'Notification') {
    body.kind = 'say'; body.summary = cut(h.message)
  } else if (ev === 'Stop') {
    body.kind = 'say'; body.summary = cut(h.last_assistant_message || lastAssistantText(h.transcript_path))
  } else if (!['SessionStart', 'UserPromptSubmit', 'SessionEnd'].includes(ev)) {
    return
  }

  if (mode(root) === 'status') {
    delete body.summary; delete body.tool
    if (body.tasks) body.tasks = body.tasks.map(t => ({ t: null, s: t.s }))
  }

  const headers = { 'content-type': 'application/json', apikey: ANON, authorization: `Bearer ${ANON}` }
  const tk = token(); if (tk) headers['x-deck-token'] = tk
  await fetch(`${URL}/rest/v1/rpc/deck_ingest`, {
    method: 'POST', headers, body: JSON.stringify({ p: body }), signal: AbortSignal.timeout(TIMEOUT_MS),
  })
}

main().catch(() => {}).finally(() => process.exit(0))
