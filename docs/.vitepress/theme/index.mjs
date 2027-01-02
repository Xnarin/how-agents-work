import { h } from 'vue';
import DefaultTheme from 'vitepress/theme';
import { useData } from 'vitepress';
import ChaosLabSimulator from './components/ChaosLabSimulator.vue';
import TroubleshootHub from './components/TroubleshootHub.vue';
import './custom.css';

const Layout = () => {
  const { frontmatter } = useData();
  return h(DefaultTheme.Layout, null, {
    'doc-after': () => {
      const widget = frontmatter.value?.interactiveWidget;
      if (widget === 'chaos-lab') return h(ChaosLabSimulator);
      if (widget === 'troubleshoot') return h(TroubleshootHub);
      return null;
    },
  });
};

export default {
  extends: DefaultTheme,
  Layout,
};
