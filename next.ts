// =============================================
// NEXT.JS E-COMMERCE + ASAAS – STARTER PACK
// App Router (Next 14+), TypeScript, rotas /api
// Inclui: Checkout ASAAS, Webhook ASAAS, Emissão NF-e (stub), Frete (stub)
// =============================================

// ─────────────────────────────────────────────
// 0) .env.local (exemplo)
// ─────────────────────────────────────────────
/*
ASAAS_API_KEY=coloque_sua_chave_privada
ASAAS_ENV=sandbox                      // sandbox | production
ASAAS_WEBHOOK_SECRET=minha_assinatura  // defina no painel ASAAS
NEXT_PUBLIC_BASE_URL=https://sualoja.com
NFE_PROVIDER=bling                     // bling | nfeio | outro (apenas rótulo)
MELHORENVIO_TOKEN=seu_token
*/

// ─────────────────────────────────────────────
// 1) app/types.ts – Tipos mínimos usados no fluxo
// ─────────────────────────────────────────────
export type CartItem = {
  sku: string
  title: string
  ncm?: string
  quantity: number
  unitPrice: number
}

export type Address = {
  cep: string
  logradouro: string
  numero: string
  complemento?: string
  bairro: string
  cidade: string
  uf: string
}

export type Customer = {
  name: string
  email: string
  phone?: string
  cpfCnpj: string
}

export type Order = {
  id: string
  number: string
  items: CartItem[]
  customer: Customer
  address: Address
  shippingService?: string
  shippingPrice?: number
  status: 'pending'|'paid'|'invoiced'|'fulfillment_ready'|'shipped'|'delivered'|'payment_failed'
  payment?: { id?: string; method?: 'pix'|'card'|'boleto'; paidAt?: string }
  invoice?: { key?: string; danfeUrl?: string; xmlUrl?: string }
  shipping?: { trackingCode?: string; labelUrl?: string }
  total: number
  createdAt: string
}

// ─────────────────────────────────────────────
// 2) app/lib/asaas.ts – SDK leve p/ ASAAS
// ─────────────────────────────────────────────
const ASAAS_BASE = process.env.ASAAS_ENV === 'production'
  ? 'https://api.asaas.com/v3'
  : 'https://sandbox.asaas.com/api/v3'

async function asaasFetch(path: string, init: RequestInit = {}) {
  const apiKey = process.env.ASAAS_API_KEY!
  const headers = new Headers(init.headers)
  headers.set('Content-Type', 'application/json')
  headers.set('access_token', apiKey)
  return fetch(`${ASAAS_BASE}${path}`, { ...init, headers, cache: 'no-store' })
}

export async function createPaymentLink(params: {
  description: string
  value: number
  billingType?: 'PIX'|'CREDIT_CARD'|'BOLETO'
  dueDate?: string
  callbackUrl?: string
  externalReference?: string
}) {
  // Docs ASAAS: POST /v3/paymentLinks
  const res = await asaasFetch('/paymentLinks', {
    method: 'POST',
    body: JSON.stringify({
      name: params.description,
      description: params.description,
      value: params.value,
      billingType: params.billingType ?? 'PIX',
      // Opcional: redirect/callback
      callback: params.callbackUrl,
      externalReference: params.externalReference,
      // Outras opções: maxInstallmentCount, dueDateLimitDays, etc.
    })
  })
  if (!res.ok) {
    const t = await res.text()
    throw new Error(`ASAAS createPaymentLink failed: ${res.status} ${t}`)
  }
  return res.json() as Promise<{ id: string; url: string }>
}

export async function getPayment(paymentId: string) {
  // GET /v3/payments/{id}
  const res = await asaasFetch(`/payments/${paymentId}`)
  if (!res.ok) throw new Error('ASAAS getPayment failed')
  return res.json()
}

// ─────────────────────────────────────────────
// 3) app/api/checkout/route.ts – cria Order e Link ASAAS
// ─────────────────────────────────────────────
import { NextRequest, NextResponse } from 'next/server'
import { createPaymentLink } from '@/app/lib/asaas'
import type { CartItem, Customer, Address, Order } from '@/app/types'

// Simulação de banco em memória (trocar por Supabase/Prisma)
const DB: { orders: Record<string, Order> } = { orders: {} }

function calcTotal(items: CartItem[], shipping = 0) {
  return items.reduce((s, i) => s + i.quantity * i.unitPrice, 0) + shipping
}

export async function POST(req: NextRequest) {
  const body = await req.json()
  const items: CartItem[] = body.items
  const customer: Customer = body.customer
  const address: Address = body.address
  const shippingService: string | undefined = body.shippingService
  const shippingPrice: number = Number(body.shippingPrice || 0)

  if (!items?.length) return NextResponse.json({ error: 'Carrinho vazio' }, { status: 400 })
  if (!customer?.cpfCnpj || !customer?.email || !customer?.name) return NextResponse.json({ error: 'Dados do cliente incompletos' }, { status: 400 })
  if (!address?.cep || !address?.cidade || !address?.uf || !address?.logradouro || !address?.numero) return NextResponse.json({ error: 'Endereço incompleto' }, { status: 400 })

  const total = calcTotal(items, shippingPrice)
  const id = crypto.randomUUID()
  const order: Order = {
    id,
    number: `VP-${Date.now()}`,
    items,
    customer,
    address,
    shippingService,
    shippingPrice,
    status: 'pending',
    total,
    createdAt: new Date().toISOString(),
  }
  DB.orders[id] = order

  // Cria Link de Pagamento ASAAS
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL!
  const payment = await createPaymentLink({
    description: `Pedido ${order.number}`,
    value: Number(total.toFixed(2)),
    billingType: 'PIX', // pode ser CREDIT_CARD/BOLETO
    callbackUrl: `${baseUrl}/api/webhooks/asaas`,
    externalReference: id,
  })

  return NextResponse.json({ orderId: id, paymentUrl: payment.url, orderNumber: order.number })
}

// ─────────────────────────────────────────────
// 4) app/api/webhooks/asaas/route.ts – confirma pagamento
// ─────────────────────────────────────────────
import { NextRequest, NextResponse } from 'next/server'

export async function POST(req: NextRequest) {
  // Verificação básica de assinatura (ajuste conforme ASAAS)
  const secret = process.env.ASAAS_WEBHOOK_SECRET
  const signature = req.headers.get('x-asaas-signature') || ''
  if (secret && signature !== secret) {
    return NextResponse.json({ ok: false, reason: 'invalid signature' }, { status: 401 })
  }

  const ev = await req.json()
  // Exemplo de payload: { event: 'PAYMENT_CONFIRMED', payment: { id, externalReference, billingType, value } }
  const eventType = ev?.event
  const payment = ev?.payment
  const orderId: string | undefined = payment?.externalReference

  if (!orderId) return NextResponse.json({ ok: true })

  // Carrega pedido (do stub)
  // @ts-ignore
  const order = (global as any).DB?.orders?.[orderId]
  if (!order) {
    // Em produção, busque no banco real (Supabase/Prisma)
  }

  if (eventType === 'PAYMENT_CONFIRMED') {
    if (order) {
      order.status = 'paid'
      order.payment = { id: payment.id, method: payment.billingType?.toLowerCase(), paidAt: new Date().toISOString() }
      // Enfileirar emissão NF-e
      fetch(`${process.env.NEXT_PUBLIC_BASE_URL}/api/invoices/emit`, {
        method: 'POST', body: JSON.stringify({ orderId }), headers: { 'Content-Type': 'application/json' }
      }).catch(() => {})
    }
  }

  if (eventType === 'PAYMENT_REFUNDED' || eventType === 'PAYMENT_CANCELLED') {
    if (order) order.status = 'payment_failed'
  }

  return NextResponse.json({ ok: true })
}

// ─────────────────────────────────────────────
// 5) app/api/invoices/emit/route.ts – emissão NF‑e (stub)
// ─────────────────────────────────────────────
import { NextRequest, NextResponse } from 'next/server'

export async function POST(req: NextRequest) {
  const { orderId } = await req.json()
  // Buscar order no banco real e montar XML
  // Aqui, você integraria com o provedor escolhido (Bling/NFE.io), ex:
  // await bling.emitirNFe(order)
  // Simulação:
  const danfeUrl = `https://danfe.exemplo/${orderId}`
  const xmlUrl = `https://xml.exemplo/${orderId}.xml`
  const key = `NFe${Date.now()}`

  // Atualiza pedido para 'invoiced' no banco real
  return NextResponse.json({ ok: true, key, danfeUrl, xmlUrl })
}

// ─────────────────────────────────────────────
// 6) app/api/shipping/quote/route.ts – cotação frete (stub)
// ─────────────────────────────────────────────
import { NextRequest, NextResponse } from 'next/server'

export async function POST(req: NextRequest) {
  const { cep, items } = await req.json()
  // Integrar com Melhor Envio: calcular com peso/dimensões
  // Simulação de retorno
  return NextResponse.json({
    services: [
      { id: 'PAC', name: 'Correios PAC', price: 24.9, etaDays: 7 },
      { id: 'SEDEX', name: 'Correios SEDEX', price: 39.9, etaDays: 3 },
    ]
  })
}

// ─────────────────────────────────────────────
// 7) app/api/shipping/label/route.ts – gerar etiqueta (stub)
// ─────────────────────────────────────────────
import { NextRequest, NextResponse } from 'next/server'

export async function POST(req: NextRequest) {
  const { orderId, serviceId } = await req.json()
  // Integrar com Melhor Envio para criar a etiqueta
  // Simulação:
  const trackingCode = `BR${Math.floor(Math.random()*1e10)}`
  const labelUrl = `https://labels.exemplo/${orderId}.pdf`
  return NextResponse.json({ ok: true, trackingCode, labelUrl })
}

// ─────────────────────────────────────────────
// 8) app/page.tsx – UI básica com checkout (link ASAAS)
// ─────────────────────────────────────────────
'use client'
import { useState } from 'react'
import type { CartItem, Customer, Address } from '@/app/types'

export default function Home() {
  const [cart, setCart] = useState<CartItem[]>([
    { sku: 'kit-detox', title: 'Kit Detox 7 Dias', quantity: 1, unitPrice: 197.00 },
    { sku: 'ozonio-30', title: 'Óleo de Ozônio 30ml', quantity: 1, unitPrice: 89.90 },
  ])
  const [loading, setLoading] = useState(false)

  async function checkout() {
    setLoading(true)
    const customer: Customer = { name: 'Cliente Teste', email: 'cliente@exemplo.com', cpfCnpj: '12345678909' }
    const address: Address = { cep: '95670000', logradouro: 'Rua A', numero: '123', bairro: 'Centro', cidade: 'Guaporé', uf: 'RS' }

    const r = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: cart, customer, address })
    })
    const data = await r.json()
    setLoading(false)
    if (data?.paymentUrl) window.location.href = data.paymentUrl
    else alert('Falha no checkout: ' + (data?.error || 'verifique os dados'))
  }

  const subtotal = cart.reduce((s, i) => s + i.quantity * i.unitPrice, 0)

  return (
    <main className="min-h-screen p-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-semibold">Loja Integrativa – Checkout ASAAS</h1>
      <p className="text-gray-600 mb-4">Exemplo funcional com link de pagamento ASAAS.</p>

      <div className="border rounded-xl p-4 mb-4">
        {cart.map((i) => (
          <div key={i.sku} className="flex items-center justify-between py-2">
            <span>{i.title} × {i.quantity}</span>
            <strong>R$ {(i.unitPrice * i.quantity).toFixed(2)}</strong>
          </div>
        ))}
        <div className="flex items-center justify-between border-t pt-3 mt-2">
          <span>Subtotal</span>
          <strong>R$ {subtotal.toFixed(2)}</strong>
        </div>
        <button onClick={checkout} disabled={loading} className="mt-4 w-full bg-black text-white py-2 rounded-lg">
          {loading ? 'Redirecionando…' : 'Finalizar com ASAAS'}
        </button>
      </div>

      <ol className="text-sm text-gray-600 list-decimal pl-5 space-y-1">
        <li>Configure suas chaves no <code>.env.local</code>.</li>
        <li>Troque o banco em memória por <strong>Supabase/Prisma</strong>.</li>
        <li>Implemente o provedor real de <strong>NF‑e</strong> na rota <code>/api/invoices/emit</code>.</li>
        <li>Ative frete e etiqueta via <strong>Melhor Envio</strong>.</li>
        <li>Ajuste o webhook do ASAAS para <code>https://SEU_DOMINIO/api/webhooks/asaas</code>.</li>
      </ol>
    </main>
  )
}

// ─────────────────────────────────────────────
// 9) Notas finais
// - Trocar stubs por integrações reais (Bling/NFE.io, Melhor Envio)
// - Adicionar autenticação (NextAuth) para painel de pedidos
// - Criar páginas: /produtos/[slug], /carrinho, /pedido/[id]
// - Implementar armazenamento seguro dos XML da NF‑e
// - Testar o fluxo end‑to‑end no ASAAS SANDBOX antes de produção
