// 技师预约与前台共用预约单、时段和改动流程。组别直接用名册当前值，离职技师的历史预约仍可查。
import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Search } from 'lucide-react';
import {
  MAX_BOOKING_NOTE,
  TECH_BOOKING_FOLLOW_UPS,
  TECH_BOOKING_STATUS_LABELS,
  TECH_BOOKING_TYPE_LABELS,
  TECH_BOOKING_TYPES,
  technicianBookingStatus,
  type BookingBoard,
  type BookingDetail,
  type TechnicianBooking,
} from '@shared/bookings';
import { PRICE_TIER_LABELS, type PriceTier } from '@shared/catalog';
import { normalizeTagCode, TAG_CODE_PATTERN } from '@shared/frontdesk';
import { shiftDate } from '@shared/labels';
import { normalizeQuery } from '@shared/pinyin-initials';
import { matchesTechnician, type RosterTechnician, type TechnicianAdminView } from '@shared/technician-admin';
import { canServe } from '@shared/technicians';
import { DataTable, type DataColumn } from '../../components/DataTable';
import { DateNav } from '../../components/DateNav';
import { Dialog } from '../../components/Overlay';
import { useToast } from '../../components/Toast';
import { Badge, Button, Card, Field, Input, Notice, Select, Textarea } from '../../components/ui';
import { api } from '../../lib/api';
import { useLivePoll } from '../../lib/livePoll';
import { useCan, useSession } from '../../lib/session';
import { formatDateTime } from '../../lib/utils';
import { BookingActionDialog, bookingFollowUp, SlotPicker, useSlots, type BookingAction } from '../bookings/BookingsPage';
import { PendingPanel, useFrontdeskOp } from '../frontdesk/pending';

export function TechnicianBookingsTab({ view }: { view: TechnicianAdminView }) {
  const can = useCan();
  const { today } = useSession();
  const [date, setDate] = useState(today);
  const [term, setTerm] = useState('');
  const [group, setGroup] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [acting, setActing] = useState<{ booking: BookingDetail; action: BookingAction } | null>(null);
  const board = useQuery({
    queryKey: ['bookings', date],
    queryFn: () => api.get<BookingBoard>(`/api/bookings?date=${date}`),
  });
  const { refetch } = board;
  useLivePoll(
    async () => {
      await refetch({ cancelRefetch: false });
    },
    [date, refetch],
    { intervalMs: 10_000, delayMs: 10_000 },
  );
  const query = normalizeQuery(term);
  const selectedGroup = view.groups.some((g) => g.active && String(g.id) === group) ? group : '';
  const matches = view.technicians.filter((t) => (!selectedGroup || t.groupId === Number(selectedGroup)) && matchesTechnician(query, t));
  const active = matches.filter((t) => t.active);
  const byId = new Map(matches.map((t) => [t.id, t]));
  const list = board.data?.bookings.filter(
    (b) => b.kind === 'technician' && (!status || technicianBookingStatus(b) === status) && ((!query && !selectedGroup) || (b.technicianId !== null && byId.has(b.technicianId))),
  );

  const columns: DataColumn<BookingDetail>[] = [
    {
      key: 'time',
      header: '预约时间 / 单号',
      cell: (b) => (
        <>
          <strong className="num">{formatDateTime(b.startsAt)}</strong>
          <div className="num text-xs text-ink-3">{b.bookingNo}</div>
        </>
      ),
    },
    {
      key: 'tech',
      header: '技师 / 组别',
      cell: (b) => (
        <>
          {b.technicianText}
          <div className="text-xs text-ink-3">{b.technicianId && byId.get(b.technicianId)?.groupName}</div>
        </>
      ),
    },
    {
      key: 'guest',
      header: '客人 / 联系电话',
      cell: (b) => (
        <>
          {b.guestName || b.memberName || '散客'}
          <div className="num text-xs text-ink-2">{b.guestPhone}</div>
        </>
      ),
    },
    {
      key: 'project',
      header: '项目 / 等级',
      cell: (b) => (
        <>
          {b.itemName ?? '到店再定'}
          {b.technicianBooking?.tier && <div className="text-xs text-ink-3">{PRICE_TIER_LABELS[b.technicianBooking.tier]}</div>}
        </>
      ),
    },
    {
      key: 'type',
      header: '预约类型 / 手牌',
      cell: (b) => (
        <>
          {b.technicianBooking ? TECH_BOOKING_TYPE_LABELS[b.technicianBooking.type] : '—'}
          <div className="num text-xs text-ink-3">{b.arrivalTagCode ?? b.technicianBooking?.tagCode}</div>
        </>
      ),
    },
    {
      key: 'status',
      header: '订单状态',
      cell: (b) => {
        const stage = technicianBookingStatus(b);
        return (
          <Badge tone={stage === 'completed' ? 'pine' : stage === 'expired' ? 'clay' : stage === 'ready' ? 'lake' : stage === 'cancelled' ? 'neutral' : 'ember'}>
            {TECH_BOOKING_STATUS_LABELS[stage]}
          </Badge>
        );
      },
    },
    {
      key: 'actions',
      header: '操作',
      cell: (b) => {
        const follow = bookingFollowUp(b);
        const act = (action: BookingAction) => setActing({ booking: b, action });
        if (b.status === 'arrived' && !b.service && can('technician.dispatch'))
          return (
            <Link className="tap relative font-bold text-pine" to={`/crm/clockroom?booking=${b.id}`}>
              去派钟
            </Link>
          );
        if (b.status !== 'pending' && b.status !== 'confirmed') return b.service?.no ?? b.cancelReason ?? '—';
        return (
          <div className="flex flex-wrap gap-1">
            {b.status === 'pending' ? (
              <Button size="sm" variant="primary" onClick={() => act(follow ? 'follow_up' : 'confirm')}>
                {follow ?? '确认'}
              </Button>
            ) : (
              <Button size="sm" variant="primary" onClick={() => act('arrive')}>
                到店
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={() => act('reschedule')}>
              改时间
            </Button>
            <Button size="sm" variant="ghost" onClick={() => act('cancel')}>
              取消
            </Button>
          </div>
        );
      },
    },
    {
      key: 'note',
      header: '提成人 / 备注',
      className: 'max-w-52 whitespace-normal break-words',
      cell: (b) => (
        <>
          {b.technicianBooking?.referrer || '—'}
          <div className="text-xs text-ink-3">{b.note}</div>
        </>
      ),
    },
  ];

  return (
    <Card className="space-y-4 p-4 md:p-5" data-testid="tech-bookings">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-[16px] font-bold">技师预约查询</h2>
        <DateNav value={date} today={today} max={shiftDate(today, 60)} onChange={setDate} />
        <Button className="ml-auto" variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)} disabled={!board.data || !active.length} data-testid="tech-booking-new">
          新建预约
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-56">
          <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
          <Input
            type="search"
            className="pl-10"
            aria-label="搜索预约技师"
            placeholder="技师号、姓名、花名或拼音首字母"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            data-testid="tech-booking-search"
          />
        </div>
        <Select fullWidth={false} aria-label="预约技师组别" value={selectedGroup} onChange={(e) => setGroup(e.target.value)} data-testid="tech-booking-group">
          <option value="">全部组别</option>
          {view.groups
            .filter((g) => g.active)
            .map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
        </Select>
        <Select fullWidth={false} aria-label="订单状态" value={status} onChange={(e) => setStatus(e.target.value)} data-testid="tech-booking-status">
          <option value="">全部订单状态</option>
          {Object.entries(TECH_BOOKING_STATUS_LABELS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Select>
      </div>
      <p className="text-[13px] text-ink-2">
        {date} · {list?.length ?? '…'} 笔预约 · {active.length} 位在职技师
        {(query || selectedGroup) &&
          active.length > 0 &&
          `（${active
            .slice(0, 5)
            .map((t) => `${t.techNo} 号 ${t.name}`)
            .join('、')}${active.length > 5 ? '等' : ''}）`}
      </p>
      <DataTable
        columns={columns}
        rows={list}
        rowKey={(b) => b.id}
        failed={board.isError}
        onRetry={() => void board.refetch()}
        retrying={board.isFetching}
        empty="未找到符合条件的技师预约"
        emptyDescription="可切换营业日查询历史和未来的订单，或调整技师和订单筛选条件。"
        testId="tech-booking-orders"
      />
      {creating && board.data && (
        <NewTechnicianBooking
          board={board.data}
          technicians={active}
          onClose={(created) => {
            setCreating(false);
            if (created) {
              setDate(created.businessDate);
              setStatus('');
            }
          }}
        />
      )}
      {acting && board.data && <BookingActionDialog board={board.data} booking={acting.booking} action={acting.action} onClose={() => setActing(null)} />}
    </Card>
  );
}

function NewTechnicianBooking({ board, technicians, onClose }: { board: BookingBoard; technicians: RosterTechnician[]; onClose: (created?: BookingDetail) => void }) {
  const session = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const lastDay = shiftDate(session.today, board.rules.maxDaysAhead);
  const [date, setDate] = useState(board.date >= session.today && board.date <= lastDay ? board.date : session.today);
  const [type, setType] = useState<TechnicianBooking['type']>('in_store');
  const [followUp, setFollowUp] = useState<TechnicianBooking['followUp']>('confirmation');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [tag, setTag] = useState('');
  const [technicianId, setTechnicianId] = useState<number | null>(technicians.length === 1 ? technicians[0]!.id : null);
  const [itemId, setItemId] = useState<number | null>(null);
  const [tier, setTier] = useState<PriceTier | null>(null);
  const [startsAt, setStartsAt] = useState<string | null>(null);
  const [referrer, setReferrer] = useState('');
  const [note, setNote] = useState('');
  const op = useFrontdeskOp<BookingDetail>({ type: 'booking_create', visitId: null, staffName: session.staff.displayName, pick: (found) => (found.type === 'booking_create' ? found.booking : null) });
  const tech = technicians.find((t) => t.id === technicianId);
  const items = board.items.filter((i) => !tech || !canServe(tech, { category: i.category, prices: i.tiers.map((p) => ({ tier: p })) }, board.tierByGrade));
  const item = items.find((i) => i.id === itemId);
  const fixedTier = item && tech && board.tierByGrade && item.tiers.length > 1 ? tech.grade : null;
  const chosenTier = item ? (fixedTier ?? (tier && item.tiers.includes(tier) ? tier : item.tiers[0]) ?? null) : null;
  const dateValid = date >= session.today && date <= lastDay;
  const slots = useSlots({ kind: 'technician', date: dateValid && tech ? date : '', technicianId, itemId });
  const guestPhone = phone.replace(/[\s-]/g, '');
  const phoneValid = /^1\d{10}$/.test(guestPhone);
  const tagCode = normalizeTagCode(tag);
  const tagValid = !tagCode || TAG_CODE_PATTERN.test(tagCode);
  const allowed = name.trim() && phoneValid && tagValid && tech && (!itemId || item) && dateValid && startsAt && slots.data?.some((s) => s.startsAt === startsAt && s.free > 0);

  const finish = (created: BookingDetail) => {
    void qc.invalidateQueries({ queryKey: ['bookings'] });
    toast({ tone: 'success', title: `已登记预约 ${created.bookingNo}`, body: `${formatDateTime(created.startsAt)} · ${created.technicianText}` });
    onClose(created);
  };
  const submit = async () => {
    if (!allowed || !tech || !startsAt || op.locked) return;
    const created = await op.submit((clientKey) => ({
      url: '/api/bookings',
      body: {
        clientKey,
        kind: 'technician',
        technicianId,
        ...(itemId ? { itemId } : {}),
        startsAt,
        guestName: name.trim(),
        guestPhone,
        note: note.trim(),
        technicianBooking: { type, followUp, tagCode, tier: chosenTier, referrer: referrer.trim() },
      },
      tagCodes: ['预约'],
      summary: `预约技师 ${tech.techNo} 号 · ${formatDateTime(startsAt)}`,
      amount: null,
    }));
    if (created) finish(created);
    else void slots.refetch();
  };

  return (
    <Dialog
      open
      title="新建预约"
      width="max-w-3xl"
      description="带 * 的项目必填。登记时占用时段，支付和提成人仅供跟进，不自动收款或计提。"
      onClose={() => onClose()}
      dismissible={!op.busy}
      footer={
        <>
          <Button variant="ghost" disabled={op.busy} onClick={() => onClose()}>
            取消
          </Button>
          <Button variant="primary" onClick={submit} disabled={!allowed || op.locked} loading={op.busy} data-testid="tech-booking-submit">
            登记预约
          </Button>
        </>
      }
    >
      <PendingPanel op={op} onResolved={finish} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3" data-testid="tech-booking-create">
        <Field label="客人姓名 *" htmlFor="tb-name">
          <Input id="tb-name" required maxLength={32} value={name} onChange={(e) => setName(e.target.value)} data-autofocus />
        </Field>
        <Field label="联系电话 *" htmlFor="tb-phone" error={phone && !phoneValid ? '请填写 11 位手机号' : null}>
          <Input id="tb-phone" required type="tel" value={phone} maxLength={20} onChange={(e) => setPhone(e.target.value)} />
        </Field>
        <Field label="手牌号" htmlFor="tb-tag" error={!tagValid ? '请核对手牌号' : null}>
          <Input id="tb-tag" value={tag} maxLength={7} placeholder="到店后可补" onChange={(e) => setTag(e.target.value)} />
        </Field>
        <Field label="预约类型" htmlFor="tb-type">
          <Select id="tb-type" value={type} onChange={(e) => setType(e.target.value as TechnicianBooking['type'])}>
            {TECH_BOOKING_TYPES.map((t) => (
              <option key={t} value={t}>
                {TECH_BOOKING_TYPE_LABELS[t]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="订单状态" htmlFor="tb-step">
          <Select id="tb-step" value={followUp} onChange={(e) => setFollowUp(e.target.value as TechnicianBooking['followUp'])}>
            {TECH_BOOKING_FOLLOW_UPS.map((s) => (
              <option key={s} value={s}>
                {TECH_BOOKING_STATUS_LABELS[s]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="提成人" htmlFor="tb-referrer">
          <Input id="tb-referrer" value={referrer} maxLength={32} onChange={(e) => setReferrer(e.target.value)} />
        </Field>
        <Field label="技师号 *" htmlFor="tb-tech">
          <Select
            id="tb-tech"
            required
            value={tech?.id ?? ''}
            onChange={(e) => {
              setTechnicianId(Number(e.target.value) || null);
              setItemId(null);
              setTier(null);
              setStartsAt(null);
            }}
          >
            <option value="">请选择技师</option>
            {technicians.map((t) => (
              <option key={t.id} value={t.id}>
                {t.techNo} 号 {t.name}
                {t.nickname && `（${t.nickname}）`}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="项目名称" htmlFor="tb-item">
          <Select
            id="tb-item"
            value={item?.id ?? ''}
            disabled={!tech}
            onChange={(e) => {
              setItemId(Number(e.target.value) || null);
              setTier(null);
              setStartsAt(null);
            }}
          >
            <option value="">到店再定 · {board.rules.defaultServiceMinutes} 分钟</option>
            {items.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name} · {i.minutes} 分钟
              </option>
            ))}
          </Select>
        </Field>
        <Field label="项目等级" htmlFor="tb-tier">
          <Select id="tb-tier" disabled={!item || !!fixedTier || item.tiers.length <= 1} value={chosenTier ?? ''} onChange={(e) => setTier(e.target.value as PriceTier)}>
            {!item && <option value="">按项目确定</option>}
            {item?.tiers.map((t) => (
              <option key={t} value={t}>
                {PRICE_TIER_LABELS[t]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="预约日期 *" htmlFor="tb-date">
          <Input
            id="tb-date"
            type="date"
            required
            value={date}
            min={session.today}
            max={lastDay}
            onChange={(e) => {
              setDate(e.target.value);
              setStartsAt(null);
            }}
          />
        </Field>
        <Field label="预约时间 *" className="sm:col-span-2 md:row-span-2">
          {tech && dateValid ? <SlotPicker kind="technician" query={slots} value={startsAt} onChange={setStartsAt} /> : <p className="text-[13px] text-ink-3">请选择技师和预约日期</p>}
          {startsAt && <span className="text-[13px] font-bold text-pine">{formatDateTime(startsAt)} 开始</span>}
        </Field>
        <Field label="备注" htmlFor="tb-note" className="sm:col-span-2 md:col-span-1">
          <Textarea id="tb-note" value={note} maxLength={MAX_BOOKING_NOTE} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {op.state.phase === 'error' && (
          <Notice tone="error" className="col-span-full">
            {op.state.message}
          </Notice>
        )}
      </div>
    </Dialog>
  );
}
