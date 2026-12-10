import { createElement, Maximize2, X } from 'lucide';

const fullScreen = ():void => {
  const mainContainer = document.getElementById('main-container');
  const panels = document.querySelectorAll(".panel");
  const allButtons: HTMLSpanElement[] = [];//temparary fix of 3 click bug issue
  const setIcon = (button: HTMLSpanElement, icon: typeof Maximize2 | typeof X) => {
    button.replaceChildren(createElement(icon, { 'aria-hidden': 'true' }));
  };

  panels.forEach(panel =>{
    const panelHeader = panel.firstElementChild as HTMLElement;
    if (!panelHeader.classList.contains("panel-header")) return;
    
    const expandBtn = document.createElement("span");
    expandBtn.classList.add('MaxBtn');
    setIcon(expandBtn, Maximize2);
    expandBtn.setAttribute('role', 'button');
    expandBtn.setAttribute('tabindex', '0');
    expandBtn.setAttribute('aria-label', 'Maximize panel');
    expandBtn.title = 'Maximize panel';
    expandBtn.setAttribute('aria-pressed', 'false');

    allButtons.push(expandBtn);

    const togglePanel = () => {
      let isMaximized = panel.classList.contains('isMaximized');

      if(!isMaximized){

        panels.forEach(p => p.classList.remove('isMaximized'))
        allButtons.forEach(btn => {
          setIcon(btn, Maximize2);
          btn.setAttribute('aria-label', 'Maximize panel');
          btn.title = 'Maximize panel';
          btn.setAttribute('aria-pressed', 'false');
        });
        
        setIcon(expandBtn, X);
        expandBtn.setAttribute('aria-label', 'Restore panel');
        expandBtn.title = 'Restore panel';
        expandBtn.setAttribute('aria-pressed', 'true');
        panel.classList.add('isMaximized');
        mainContainer?.classList.add('isFocused')
      }else {
        setIcon(expandBtn, Maximize2);
        expandBtn.setAttribute('aria-label', 'Maximize panel');
        expandBtn.title = 'Maximize panel';
        expandBtn.setAttribute('aria-pressed', 'false');
        panel.classList.remove('isMaximized');
        mainContainer?.classList.remove('isFocused')
      }
      
      setTimeout(()=>{
        window.dispatchEvent(new Event('resize'));
      },50);

    };
    expandBtn.addEventListener('click', togglePanel);
    expandBtn.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        togglePanel();
      }
    });

    panelHeader.appendChild(expandBtn);
  })
}


export default fullScreen;
