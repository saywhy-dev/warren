import * as React from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Button, IconButton } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { Kbd } from '@/components/ui/kbd';
import { StatusDot, StatusMark } from '@/components/ui/status-dot';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  SettingsSection,
} from '@/components/ui/item-group';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  ListRow,
  ListRowActionButton,
  ListRowActions,
  ListRowLabel,
  ListRowLabelText,
  ListRowMain,
  ListRowMeta,
} from '@/components/ui/list-row';
import {
  cardSurfaceClass,
  controlFieldClass,
  elevatedMenuSurfaceClass,
  menuItemInteractiveClass,
} from '@/theme/surface';
import { cn, isImeEvent } from '@/lib/utils';

// 保留 React 命名空间引用提示，确保插件环境与宿主共享一致的 JSX/createElement 契约。
export type PluginReact = typeof React;

/**
 * 插件能用的宿主 UI —— **单一出口**。
 *
 * 为什么要有它：插件 bundle 是独立的一份 ESM，走 `warren-plugin://` 供给，**import 不到宿主的
 * 模块图**（`@/components/ui/*` 对它是不可见的）。没有这层，插件只能手写 `<div className="rounded-md
 * border border-border">` —— 那等于每个插件自己抄一遍设计契约，token / recipe / 角形状全绕过了。
 *
 * 规矩（和宿主自己的组件用法一致，见 `components/ui/README.md`）：
 * - 用这里的组件，**不要**自己拼 chrome；要特殊布局就用 `cn` 拼 Tailwind 工具类。
 * - 几何 / 颜色只从组件和 recipe（`cardSurfaceClass` / `controlFieldClass`）来，不写死 hex / `h-8`。
 * - 这份清单就是**兼容面**：插件只能拿到这里有的东西，加东西是加法，改/删要走 `apiVersion`。
 *
 * 这是 renderer 与插件之间的边界，所以留在渲染层而非 `shared/`——它不过 RPC。
 */
// PA2：构造独立冻结包装器作为 PLUGIN_UI.toast，绝不直接冻结 sonner 全局单例（防影响宿主/测试 spyOn）
const pluginToastFn = ((...args: Parameters<typeof toast>) => toast(...args)) as typeof toast;
for (const key of Object.keys(toast) as Array<keyof typeof toast>) {
  const member = toast[key];
  Object.defineProperty(pluginToastFn, key, {
    value: typeof member === 'function' ? member.bind(toast) : member,
    enumerable: true,
    configurable: false,
    writable: false,
  });
}
const frozenToast = Object.freeze(pluginToastFn);

export interface SimpleMenuItem {
  id: string;
  label: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  icon?: React.ReactNode;
}

export interface SimpleMenuGroup {
  label?: React.ReactNode;
  items: SimpleMenuItem[];
}

export interface SimpleMenuProps {
  trigger: React.ReactElement;
  label?: React.ReactNode;
  items?: SimpleMenuItem[];
  groups?: SimpleMenuGroup[];
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
  contentClassName?: string;
}

/**
 * 声明式菜单薄封装：内部严格遵循 `@base-ui/react` 契约（`<Group>` 包 `<Label>`、`<Item onClick>`、`<Trigger render>`），
 * 防止第三方插件误踩 `MenuGroupContext is missing` 白屏或 `onSelect` 无响应陷阱。
 */
function SimpleMenu({
  trigger,
  label,
  items,
  groups,
  align = 'start',
  side = 'bottom',
  contentClassName,
}: SimpleMenuProps) {
  const normalizedGroups: SimpleMenuGroup[] = groups?.length ? groups : items?.length ? [{ label, items }] : [];
  return React.createElement(
    DropdownMenu,
    null,
    React.createElement(DropdownMenuTrigger, { render: trigger }),
    React.createElement(
      DropdownMenuContent,
      { align, side, className: contentClassName },
      normalizedGroups.map((group, groupIndex) =>
        React.createElement(
          React.Fragment,
          { key: groupIndex },
          groupIndex > 0 ? React.createElement(DropdownMenuSeparator) : null,
          React.createElement(
            DropdownMenuGroup,
            null,
            group.label ? React.createElement(DropdownMenuLabel, null, group.label) : null,
            group.items.map((item) =>
              React.createElement(
                DropdownMenuItem,
                {
                  key: item.id,
                  disabled: item.disabled,
                  variant: item.destructive ? 'destructive' : 'default',
                  onClick: item.onClick,
                },
                item.icon ?? null,
                item.label,
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

export interface SimpleSelectOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
}

export interface SimpleSelectGroup {
  label?: React.ReactNode;
  options: SimpleSelectOption[];
}

export interface SimpleSelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
  label?: React.ReactNode;
  options?: SimpleSelectOption[];
  groups?: SimpleSelectGroup[];
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  className?: string;
  contentClassName?: string;
}

/** 声明式选择器薄封装：内建 `<SelectGroup><SelectLabel>`，避免第三方插件漏包引发上下文错误。 */
function SimpleSelect({
  value,
  defaultValue,
  onValueChange,
  placeholder,
  label,
  options,
  groups,
  disabled,
  id,
  'aria-label': ariaLabel,
  className,
  contentClassName,
}: SimpleSelectProps) {
  const normalizedGroups: SimpleSelectGroup[] = groups?.length ? groups : options?.length ? [{ label, options }] : [];
  const labelMap = new Map<string, React.ReactNode>();
  for (const group of normalizedGroups) {
    for (const opt of group.options) {
      labelMap.set(opt.value, opt.label);
    }
  }
  return React.createElement(
    Select,
    {
      value,
      defaultValue,
      disabled,
      onValueChange: (next) => {
        if (next !== null && next !== undefined) onValueChange?.(String(next));
      },
    },
    React.createElement(
      SelectTrigger,
      { id, 'aria-label': ariaLabel, className },
      React.createElement(SelectValue, {
        placeholder,
        // oxlint-disable-next-line react/no-children-prop -- .ts 文件无 JSX，需向 @base-ui/react SelectValue 传入函数式 children
        children: (current: unknown) => {
          if (current === null || current === undefined || current === '') return placeholder ?? null;
          return labelMap.get(String(current)) ?? String(current);
        },
      }),
    ),
    React.createElement(
      SelectContent,
      { className: contentClassName },
      normalizedGroups.map((group, groupIndex) =>
        React.createElement(
          React.Fragment,
          { key: groupIndex },
          groupIndex > 0 ? React.createElement(SelectSeparator) : null,
          React.createElement(
            SelectGroup,
            null,
            group.label ? React.createElement(SelectLabel, null, group.label) : null,
            group.options.map((opt) =>
              React.createElement(SelectItem, { key: opt.value, value: opt.value, disabled: opt.disabled }, opt.label),
            ),
          ),
        ),
      ),
    ),
  );
}

export const PLUGIN_UI = Object.freeze({
  // 工具
  cn,
  isImeEvent,
  toast: frozenToast,
  cardSurfaceClass,
  controlFieldClass,
  elevatedMenuSurfaceClass,
  menuItemInteractiveClass,
  // 图标（`components/icons.tsx` 与 `PluginBrandGlyph` 是图标单源，插件不引图标包）
  Icon,
  PluginBrandGlyph,
  // 基础控件
  Button,
  IconButton,
  Input,
  Textarea,
  Switch,
  Checkbox,
  Badge,
  Kbd,
  StatusDot,
  StatusMark,
  Separator,
  Spinner,
  Alert,
  AlertTitle,
  AlertDescription,
  // 卡片与分栏
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardAction,
  CardContent,
  CardFooter,
  SettingsSection,
  ItemGroup,
  Item,
  ItemMedia,
  ItemContent,
  ItemTitle,
  ItemDescription,
  ItemActions,
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
  // 表单
  Field,
  FieldLabel,
  FieldDescription,
  FieldError,
  // 对话框
  Dialog,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  // 确认框（破坏性操作用它，别用 Dialog 自己拼）
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
  // 选择器
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
  SelectLabel,
  SelectSeparator,
  // 菜单
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  // 声明式防白屏薄封装（内建 Group + Label + onClick）
  SimpleMenu,
  SimpleSelect,
  // 提示
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
  TooltipContent,
  // 容器
  ScrollArea,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
  EmptyContent,
  // 列表行（插件面板里的行用它，别手写 hover / 选中态）
  ListRow,
  ListRowMain,
  ListRowLabel,
  ListRowLabelText,
  ListRowMeta,
  ListRowActions,
  ListRowActionButton,
} as const);

export type PluginUi = typeof PLUGIN_UI;
