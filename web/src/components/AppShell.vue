<!--
职责：提供工作台侧栏、页面导航和路由出口。
关键方法与用法：根据当前路由计算页面区段并渲染 `RouterView`；由 `App.vue` 作为全局应用外壳使用。
-->

<script setup lang="ts">
import {pageBreadcrumbKey,type PageBreadcrumb} from '../composables/usePageBreadcrumbs';
const route = useRoute();
const pageBreadcrumbs=shallowRef<PageBreadcrumb[]>([]);
provide(pageBreadcrumbKey,items=>{pageBreadcrumbs.value=items;});
watch(()=>route.fullPath,()=>{pageBreadcrumbs.value=[];},{flush:'sync'});
const breadcrumbs=computed(()=>pageBreadcrumbs.value.length?pageBreadcrumbs.value:[{title:section.value}]);
const navItems=[{label:'出题项目',to:'/',icon:'grid'},{label:'材料库',to:'/materials',icon:'file'},{label:'任务监控',to:'/monitor',icon:'activity'},{label:'成果库',to:'/results',icon:'file'},{label:'系统设置',to:'/settings',icon:'settings'}] as const;
const section = computed(() => route.path.startsWith('/materials')?'材料库':route.path==='/monitor'?'任务监控':route.path==='/results'?'成果库':route.path==='/settings'?'系统设置':route.path.startsWith('/workflows/')?'题目详情':route.path.startsWith('/projects/')?'期次':route.path.startsWith('/project-groups/')?'主项目期次':'出题项目');
function isActive(path:string){return path==='/'?route.path==='/'||route.path.startsWith('/project-groups/')||route.path.startsWith('/projects/')||route.path.startsWith('/workflows/'):path==='/materials'?route.path.startsWith('/materials'):route.path===path;}
</script>
<template>
 <Row stack-on-mobile y="stretch" :class="route.path.startsWith('/materials')?'app-shell material-library-shell':'app-shell'" :gap="0">
  <aside class="app-sidebar"><Column :gap="16" class="lg:h-full">
   <RouterLink to="/" class="cursor-pointer"><Row :gap="10" y="center"><Row class="h-32 w-32 rounded-lg bg-primary text-surface p-6" x="center" y="center"><UiIcon name="layers" /></Row><span class="text-base font-bold tracking-tight text-ink-heading">ai-distill</span></Row></RouterLink>
   <nav aria-label="主导航"><Row stack-on-desktop :gap="4" class="app-nav">
    <RouterLink v-for="item in navItems" :key="item.to" :to="item.to" class="app-nav-link" :class="isActive(item.to)?'app-nav-active bg-primary-soft':''" :aria-current="isActive(item.to)?'page':undefined"><Row :gap="10" class="py-10" y="center"><UiIcon :name="item.icon" /><span>{{ item.label }}</span></Row></RouterLink>
   </Row></nav>
  </Column></aside>
  <Column :gap="0" class="min-w-0 flex-1" :class="route.path.startsWith('/materials')?'min-h-0':''">
   <header class="border-b border-line bg-surface"><Row x="between" wrap y="center" class="px-16 py-12 lg:px-24" :gap="8"><nav aria-label="面包屑" class="min-w-0"><Row wrap :gap="8" class="text-sm"><template v-for="(item,index) in breadcrumbs" :key="`${index}-${item.to??item.title}`"><span v-if="index" aria-hidden="true" class="text-line-strong">/</span><RouterLink v-if="item.to&&index<breadcrumbs.length-1" :to="item.to" class="link-text break-words">{{ item.title }}</RouterLink><span v-else aria-current="page" class="font-medium break-words">{{ item.title }}</span></template></Row></nav></Row></header>
   <main class="mx-auto w-full max-w-content min-w-0 flex-1 px-16 py-16 lg:px-24" :class="route.path.startsWith('/materials')?'flex flex-col min-h-0':''"><RouterView :key="route.path.startsWith('/materials')?'/materials':route.fullPath" /></main>
  </Column>
 </Row>
</template>
<style scoped>
@media (min-width: 1024px) {
 .material-library-shell { height: 100vh; min-height: 0; overflow: hidden; }
}
</style>
